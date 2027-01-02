# AS2

AS2 exchanges files with a partner over HTTP: each message is signed and encrypted, and the partner
answers with a signed receipt (MDN) that holds the digest of what it received. That receipt is the
proof of delivery, and Libredi keeps it with the file.

The `as2-gateway` service speaks AS2; the `connectors` do the rest. This page is for the person who
runs Libredi: how to switch AS2 on, add a partner, and change a certificate. Why the gateway is
[OpenAS2](https://github.com/OpenAS2/OpenAs2App) and what Libredi adds to it is in
[ADR 13](adr/0013-as2-gateway.md); how the two services work together is in the
[gateway's README](../infra/as2-gateway/README.md).

Status: planned for v1.1. It is off unless you switch it on, and it was tested with four other
implementations of AS2 ([the matrix](../infra/as2-eval/README.md)), not yet with a partner in
production.

## Switching it on

AS2 needs an address that partners reach over HTTPS: the `tls` profile, or a proxy of yours in front
of Libredi ([install](install.md)). Then:

1. In `.env`, add the overlay, its profile, and your address, without a path:

   ```sh
   COMPOSE_FILE=compose.yaml:compose.as2.yaml
   COMPOSE_PROFILES=as2,tls
   LIBREDI_AS2_PUBLIC_URL=https://edi.example.org
   ```

   Keep the overlays and the profiles you have already; `compose.as2.yaml` comes after
   `compose.images.yaml`. Behind a proxy of yours, the name in the address is also one of
   `LIBREDI_HOSTS`: Libredi refuses (HTTP 421) a request for a name it does not know. Your proxy
   then lets through bodies of 70 MiB that take minutes, and is the only one in
   `LIBREDI_TRUSTED_PROXIES`, or all your partners count as one address for the limit of requests.

2. Run `scripts/init-env.sh`: it creates the folder of the messages on their way (`./data/as2`).

3. Build the gateway and start:

   ```sh
   docker compose build as2-gateway
   ```

   ```sh
   docker compose up --detach --wait
   ```

   The image is built on your machine, from the sources of OpenAS2: none is published.

The gateway needs 1.5 GiB of memory. With the overlay, the proxy gives every request 15 minutes to
arrive instead of 30 seconds, as a large file over a slow line takes minutes. Clients that are slow
on purpose can then keep their connections open for longer, on the whole address, within the limits
of connections and of requests per client address ([before exposing the
stack](operations.md#before-exposing-the-stack)). `LIBREDI_PROXY_BODY_TIMEOUT` sets another limit.

Partners reach two paths of your address, and nothing else of AS2: `/as2` for messages, and
`/as2/receipts` for the receipts that come later.

## Certificates

A certificate belongs to an **AS2 identifier** of an environment: yours (`LIBREDI` below, choose
your own) or a partner's. Yours have a private key, which the api seals for the connectors and
never shows again. You can have one identifier for all your partners, or several.

Partners accept a certificate because you gave it to them, not because an authority signed it: one
you make yourself is usual. RSA, 2,048 bits at least. For example, for two years, with a key that
nobody else of the machine can read (`umask`):

```sh
umask 077
openssl req -x509 -newkey rsa:3072 -nodes -days 730 -subj '/CN=LIBREDI AS2' \
  -keyout as2.key -out as2.pem
```

Add it, as an admin of the environment (`$LIBREDI_API` is the address of your api, such as
`https://edi.example.org/api`, and `$TOKEN` an admin token):

```sh
jq -n --rawfile c as2.pem --rawfile k as2.key \
  '{as2Id: "LIBREDI", certificate: $c, privateKey: $k}' |
  curl --fail-with-body -X POST "$LIBREDI_API/environments/production/as2-certificates" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @-
```

Then remove `as2.key` from your disk, or keep it where you keep your secrets. Send `as2.pem` to your
partners; never the key.

## Adding a partner

Exchange this with the partner, and check the fingerprints of the certificates by another channel
than the one that carried them:

| You give | The partner gives |
| --- | --- |
| Your address, `https://edi.example.org/as2` | Its address |
| Your AS2 identifier | Its AS2 identifier |
| Your certificate | Its certificate |
| Signed (SHA-256) and encrypted (AES-256) messages; a signed receipt asked for | Whether it answers with the receipt at once (`sync`) or later (`async`) |

1. Add the partner's certificate, without a private key:

   ```sh
   jq -n --rawfile c acme.pem '{as2Id: "ACME", certificate: $c}' |
     curl --fail-with-body -X POST "$LIBREDI_API/environments/production/as2-certificates" \
       -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @-
   ```

2. Create the endpoint. Its name is the one your flows give, in lower case:

   ```sh
   curl --fail-with-body -X POST "$LIBREDI_API/environments/production/endpoints" \
     -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data '{
       "partnerId": "12", "name": "acme-as2", "kind": "as2",
       "settings": { "url": "https://as2.acme.example/in", "as2From": "LIBREDI", "as2To": "ACME" }
     }'
   ```

3. Within a minute the gateway knows the partner. Ask it to send a test file, then send one
   with a flow whose destination is the endpoint. The connection test of the console does not cover
   AS2: these two files are the test.

The files the partner sends are recorded as messages of the endpoint, like those of any other
transport, and go through its inbound flows. An endpoint both sends and receives.

| Setting | Default | |
| --- | --- | --- |
| `url` | | Where the partner receives. HTTPS; HTTP needs `"allowHttp": true` |
| `as2From`, `as2To` | | Your identifier and the partner's. Two endpoints in use never have the same pair, either way round, in one environment or in two: a message names nothing else. For tests with the same partner, take another identifier of yours, such as `LIBREDI-TEST` |
| `receipt` | `sync` | `async` when the partner sends its receipts later. Ask for it too when it takes more than five minutes to read a large file: a receipt at once is not waited for longer |
| `receiptUrl` | | Where the partner takes our receipts that come later, when it is another host than `url`. A message never decides that alone |
| `compress` | `false` | Compress before signing |
| `encryption`, `signature` | `aes256`, `sha256` | Also `aes192`, `aes128`; `sha384`, `sha512` |
| `acceptUnencrypted` | `false` | Take signed messages that are not encrypted. One that is not signed is always refused |
| `contentType` | `application/EDIFACT` | What we say the files are |

A partner on your own network needs its host in `egress.allow`
([outbound destinations](connectors.md#outbound-destinations)).

## Changing a certificate

An alert warns 30 days before a certificate in use ends
([runbook](runbook.md#libredias2certificateexpiring)). An identifier can have two certificates at
once, so messages go on while each side changes at its own pace.

**Yours:**

1. Add the new one to the same identifier, with its private key. It is the `next` one: messages
   encrypted to it are understood at once, and the current one still signs.
2. Send it to every partner that knows this identifier, and wait until each has installed it.
3. Make it the current one: it signs from now on. Messages a late partner still encrypts to the
   previous one are understood.

   ```sh
   curl --fail-with-body -X POST -H "Authorization: Bearer $TOKEN" \
     "$LIBREDI_API/environments/production/as2-certificates/$ID/promotion"
   ```

4. Delete the previous one once every partner uses the new one. An identifier has two at most, so
   the next change waits for it, and until then a message signed or encrypted with the old key is
   taken:

   ```sh
   curl --fail-with-body -X DELETE -H "Authorization: Bearer $TOKEN" \
     "$LIBREDI_API/environments/production/as2-certificates/$ID"
   ```

**A partner's:** first check its fingerprint by another channel than the mail that carried it, such
as a telephone number you had before: who has a certificate of the partner here can send in its
name, and read what you send to it. Then add it to the partner's identifier. What the partner signs
with either is accepted. Once the partner says that it can read messages encrypted to the new one,
make it current, and delete the previous one later.

If a partner was not ready, make the previous one current again: the same call, with its `id`.
`GET …/as2-certificates` lists them, with their `id`, their state and their end.

## Keys and incidents

- **The sealing keys come first.** The api refuses a private key until the installation has them
  ([operations](operations.md#the-sealing-keys-of-the-secrets)). They are not in a backup of the
  database: without them, the AS2 keys in it cannot be opened, so keep them apart, and safe.
- **A private key that others may have** is not one to change at ease: add a new certificate, make
  it the current one, delete the other at once rather than later, and tell your partners by
  telephone. Messages they still encrypt to it are refused until they have the new one.
- **A partner's key that others may have**: the same, from your side. Delete its certificate as soon
  as the new one is current; to stop everything meanwhile, disable the endpoint.
- **A deleted key** leaves the gateway within three minutes, and stays, sealed, in the backups you
  made before.
- **Compare fingerprints** without their colons and capitals. The api gives the one of
  `openssl x509 -in acme.pem -noout -fingerprint -sha256 | cut -d = -f 2 | tr -d : | tr A-F a-f`.
- **`./data/as2` holds the files themselves**, like the archive: the same disk, encrypted if that
  one is. Our private keys are in the memory of the machine, which may swap to a disk: encrypt it
  too, or have no swap.
- **Test and production share the gateway.** Their certificates and identifiers are their own, and
  an endpoint of test never takes the messages of one of production.

## What a message says

A file sent over AS2 is **delivered** when the partner's receipt is signed with its certificate,
names the message, says that it was processed, and holds the digest of what was sent. The console
shows the receipt under the file, on the page of the message: when it came, the partner's answer,
the digest, and the Message-ID to give the partner when it looks for the message.

Otherwise the delivery is tried again for a day, like any other, but less and less often when the
partner may have the message. Then it fails with one of these:

| Code | Means | Do |
| --- | --- | --- |
| `AS2_NOT_READY` | The gateway was not given the endpoint | The connectors' log says why: a certificate, the settings ([runbook](runbook.md#libredias2endpointnotready)) |
| `AS2_REFUSED` | The partner answered that it did not take the message; its reason follows | `decryption-failed`, `authentication-failed`, `integrity-check-failed`: one of the two sides has the wrong certificate. `duplicate-document`: it has the message from a try before, whose receipt was lost. Ask it, and do not replay: a replay is a new message, which it would take twice |
| `AS2_RECEIPT_INVALID` | The receipt proves nothing: not signed by the partner, or another digest | Ask the partner for its certificate, and whether it changes the files it receives |
| `AS2_NO_RECEIPT` | No receipt came | The partner may have the message: ask before you send it again |
| `AS2_HTTP_ERROR` | The partner's server answered with an error | The partner's side |
| `AS2_GATEWAY_STOPPED` | The gateway stopped while it sent | Tried again under the same Message-ID, by which the partner knows a message it already has |

A replay sends a new message, with another Message-ID.

### A file set aside

The partner has its receipt, and Libredi could not make a message of the file: its content is not
the one that was described, or the api refuses it for good. The connectors log it, the alert
[`LibrediFilesSetAside`](runbook.md#libredifilessetaside) says so, and both halves of it stay in
`data/as2/set-aside/<id of the endpoint>/`: `<name>.data`, the file, and `<name>.json`, what the
message said of it. Once the cause is fixed, move both back to `data/as2/inbox/<id of the
endpoint>/`, the `.data` first: the connectors take them within seconds.

## Limits

- **50 MiB** for a file, like every transport (`LIBREDI_PARTNER_MAX_FILE_BYTES`). A larger one, or
  an empty one, gets a negative receipt: the partner never holds the proof of a file we do not
  have.
- **70 MiB** for a message, which is a file of 50 MiB in base64. To raise it:
  `LIBREDI_AS2_MAX_BYTES` and `LIBREDI_AS2_HEAP` (ten times as much, and 64 MiB), the gateway's
  `mem_limit` in a `compose.override.yaml` (768 MiB more than the heap), `LIBREDI_AS2_MAX_BODY` for
  the proxy, and `LIBREDI_PARTNER_MAX_FILE_BYTES`.
- **Large files go one at a time** in each direction, and wait on the disk until then.
- **Two messages at once to one partner.** With thousands for one that is slow to answer, at most
  500 files are on the disk and the others stay in the queue. None fails for having waited its
  turn.
- **One gateway sends.** `LIBREDI_AS2_RECEIVERS=2` adds two that only receive, so that partners are
  answered while the first one starts again.
- **An endpoint or a partner turned off** takes no message, within a minute: the gateway refuses
  it. What came just before waits in the folder until it is turned on again.
- **Files wait** when the gateway, the api or PostgreSQL is down, and are taken afterwards; an alert
  says so after a quarter of an hour.
- **The folder `./data/as2` holds what is on its way.** What was not sent is sent again from the
  archive. What was received is there alone until it is recorded: seconds, or hours while the api is
  down or a partner is at its quota, and the partner has its receipt. So it stays when you restore a
  database or move the installation: stop the proxy, wait until `inbox/` is empty, then the rest.

## Switching it off

Take `compose.as2.yaml` and the profile out of `.env`, then
`docker compose up --detach --remove-orphans`. The endpoints and the certificates stay in the
database; deliveries to an AS2 endpoint then fail with `UNKNOWN_ENDPOINT`.

## Licence

OpenAS2 is under the GPL-3.0. It runs in its own container, unlinked with Libredi's services. The
image is built from [the sources of version
4.15.0](https://github.com/OpenAS2/OpenAs2App/tree/850389f6540bdd3a76cf2a5a9c24371b1661e732), with
the patches and the modules of [`infra/as2-gateway`](../infra/as2-gateway), which are under the
same licence. Libredi is not affiliated with the OpenAS2 project.
