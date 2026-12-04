# 13. AS2 gateway: OpenAS2

- Status: accepted
- Date: 2026-12-04
- Decided by: the founder ("OpenAS2 if it is reliable"), on the measurements below

## Context

[ADR 3](0003-reuse-before-build.md) reuses OpenAS2 (GPL-3.0) for the `as2-gateway` unless our own
service passes the interoperability gate; [ADR 10](0010-service-boundaries-and-communication.md)
leaves the choice to the interoperability spike ([#167](https://github.com/imapanda/libredi/issues/167)).
A prototype of our own exists in Go (#342; it becomes the AS2 test partner `tools/as2-partner`). The founder prefers OpenAS2
to a gateway of our own **if it is reliable**. This ADR records the measurements that answer that
question, made with the test bench of [`infra/as2-eval`](../../infra/as2-eval/README.md).

Everything below was measured on 2026-12-04 on one x86-64 cloud machine (16 vCPUs, shared), with
OpenAS2 **4.15.0** built from its tagged commit (`850389f`), test certificates made for the run and
synthetic files only. The other stations are the Go prototype of #342, run as a partner, and
OpenSSL 3.5 (`openssl cms`), which builds and checks the messages by hand.

### Interoperability

Every message is signed (SHA-256) and encrypted (AES-256-CBC); each line was run with and without
compression (zlib, RFC 3274), with a synchronous and an asynchronous signed MDN, and the MIC of the
MDN was checked against the one the sender computed.

| Exchange | Synchronous MDN | Asynchronous MDN | Compressed |
| --- | --- | --- | --- |
| OpenSSL to OpenAS2 | passes | passes | passes |
| OpenAS2 to OpenSSL (decrypted, verified, uncompressed, compared byte for byte) | no MDN asked | no MDN asked | passes |
| Go prototype to OpenAS2 | passes | passes | passes |
| OpenAS2 to Go prototype | passes | passes | passes |

**OpenAS2 itself caused no interoperability failure.** The failures found were all on our side:

- the Go prototype refused a signature sent in binary, which RFC 4130 allows and OpenAS2 does;
- it refused a signature without the signer's certificate inside, which OpenAS2 sends (the pinned
  certificate is enough);
- it could not read compressed data in BER with indefinite lengths, as BouncyCastle writes it.

The three are fixed, with tests, on the branch of #342. OpenSSL needed the same three allowances
(`-certfile`, a splitter for the binary signature, a BER reader). A gateway of our own would meet
such variants partner after partner; OpenAS2 has met them for ten years.

### Security of the receiver

With `reject_unsigned_messages=true` (upstream ships `false`), OpenAS2 refused, stored nothing,
and answered with a signed negative MDN:

| Message | MDN disposition |
| --- | --- |
| encrypted, not signed | `processed/error: signed-message-required` |
| signed with another partner's key | `processed/error: integrity-check-failed` |
| signed, then changed | `processed/error: integrity-check-failed` |

**It does not detect duplicates**: the same Message-ID received twice is processed twice, answered
`processed` twice, and its inbox file is written again under the same name. Libredi must
deduplicate after the gateway; its intake already does, by the SHA-256 of the content.

### Large files and load

| Measurement | Result |
| --- | --- |
| 50 MB, OpenAS2 to Go, synchronous MDN | sent and acknowledged in 1.0 s, content identical |
| 50 MB, Go to OpenAS2, synchronous MDN | 0.97 s, content identical |
| 50 MB, Go to OpenAS2, compressed, asynchronous MDN | 1.15 s, content identical |
| 50 MB, OpenSSL to OpenAS2, synchronous MDN | 2.0 s, content identical |
| 200 orders received (sequential, synchronous MDN) | 2 s in all, 5 ms each on average, no error |
| 200 orders and 20 files of 1 MB sent from its outbox | all 220 acknowledged within 4 s |

### Resources

| State | Memory (RSS) | CPU |
| --- | --- | --- |
| idle after start | 280 MiB, 108 threads | 0.1 % |
| during the 50 MB transfers | 615 MiB at most | up to 127 % |
| during the load above | 459 MiB at most | 182 % on average, 370 % at most |
| idle after the load | 448 MiB (the heap grows and stays) | 0.1 % |

The JVM runs with `-Xmx384m` by default, enough for 50 MB messages. For comparison, a station of the
Go prototype takes 3 MiB idle. The image is 180 MB (JRE 21 on Ubuntu 22.04). OpenAS2 also keeps a
copy of every message it receives and sends: 259 MB after these tests, to purge on a schedule.

### Stopping in the middle of a transfer

Through a proxy limited to 5 MB/s, a 50 MB transfer takes about ten seconds; OpenAS2 was stopped
four seconds in.

| Case | Outcome |
| --- | --- |
| OpenAS2 sending, stopped with SIGTERM | it finishes the transfer before stopping: delivered once, MDN received; only its tracking database misses the last event (closed first) |
| OpenAS2 sending, killed (SIGKILL) | not delivered and **not sent again**: at start, OpenAS2 reports the interrupted send ("may have been sent") and later moves it to its error folder. No duplicate, but no delivery until someone sends it again |
| OpenAS2 receiving, SIGTERM or SIGKILL | the sender gets a connection error; OpenAS2 keeps nothing and sends no MDN. Clean: the sender retries |

A failed send (partner down, error MDN) is retried by its resender module, with the **same
Message-ID**, after `resenddelay`, up to `resend_max_retries`: we saw it in the tests.

### The project

- Licence: **GPL-3.0**. Libredi is AGPL-3.0; OpenAS2 runs as its own container, without linking,
  as SFTPGo does (ADR 3): compatible.
- Activity: 11 releases in 2026 (4.8.1 in March to 4.15.0 on 2026-11-05), 132 merged pull requests
  and 15 issues opened, 17 closed, in the last twelve months; last commit 2026-12-03.
- Risk: **one maintainer** made 527 of the commits; the next contributors have 42 or fewer.
- No image is published (Docker Hub `openas2/openas2` has no tag): we build our own, from a pinned
  commit, as the bench does.
- Known vulnerabilities (grype 0.122.1 on the image, osv-scanner 2.7.1 on the sources): none
  published for OpenAS2 itself; **none in the libraries it runs on** (BouncyCastle 1.86, Jackson
  2.22, Jersey 4.0.3, H2 2.5); 3 critical and 5 high in **optional database tools** shipped under
  `resources/db` (commons-collections 3.1, dom4j 1.4, a PostgreSQL driver of 2016), which the
  server does not load; 200 medium and 41 low in Ubuntu packages of the base image. The optional
  web console (`WebUI`, not deployed) has 68 findings in its JavaScript dependencies.

### How Libredi would use it

- **Sending**: the connectors write the file into `outbox/<partner>` (a drop folder, which they
  already handle, [docs/connectors.md](../connectors.md)); OpenAS2 signs, encrypts, sends and waits
  for the MDN. The outcome is in its tracking table `msg_metadata` (H2 by default, PostgreSQL
  possible) and in its MDN folder; the connectors turn it into a `transport.result`.
- **Receiving**: OpenAS2 writes the file under `<sender>-<receiver>/inbox/<Message-ID>` through a
  temporary folder, and its headers next to it; the connectors' drop-folder poller hands it to the
  intake, which deduplicates.
- **Configuration**: partners and partnerships in `partnerships.xml` (reloaded every few seconds)
  or in a database table (`DbPartnershipFactory`); certificates in a PKCS#12 keystore (reloaded);
  a REST API (basic authentication) lists and changes partners, partnerships and certificates; a
  health check answers on its own port.
- **Missing**: Libredi has to generate that configuration from its partners and certificates;
  supervise the pending and error folders, because an interrupted send is not retried; purge the
  stored copies; and turn the tracking table into results. The REST API answers some errors with a
  Java stack trace: it must stay on the internal network.

## Decision

**OpenAS2 is the AS2 gateway of Libredi**, run as the `as2-gateway` container. It is reliable on
the measurements above, under the rules below; every deployment and every upgrade keeps them.

### Rules

1. **Unsigned messages are refused**: `reject_unsigned_messages=true` is mandatory, in the
   configuration Libredi generates and checked by a test; upstream's default is `false`.
2. **Libredi's own image**, built from a pinned OpenAS2 release commit on pinned base images,
   **without `resources/db`** (the optional database tools, with the old libraries that carry the
   critical and high findings) and without the web console. Its scan runs in CI.
3. **Supervision and recovery after a hard stop**: a send cut off by SIGKILL is not retried by
   OpenAS2. Libredi watches its pending and error folders, raises an alert for each such message,
   and offers to send it again; failed sends with a final error MDN are alerted the same way.
4. **The intake's deduplication by SHA-256 stays the guarantee** against duplicates: OpenAS2 does
   not detect a Message-ID received twice.
5. **A separate container**, never linked into Libredi's code, because of its GPL-3.0 licence;
   Libredi (AGPL-3.0) talks to it through folders and its REST API only.
6. **Single-maintainer risk**: OpenAS2 is followed at each release (the bench of
   `infra/as2-eval` before each upgrade). If it stops being maintained, Libredi forks it
   (GPL-3.0), or falls back to its own gateway, starting from the AS2 test partner of
   `tools/as2-partner` (from #342), which the bench keeps working against OpenAS2.
7. **Hardened configuration**: AES and SHA-2 only, the REST API and the health check on the
   internal network only (some API errors carry a Java stack trace), no example partners.

### Integration plan (milestone M8, about 8 days)

| Step | Days |
| --- | --- |
| Image (rule 2) and hardened configuration (rules 1, 7), with their tests | 2 |
| Configuration generated from Libredi's partners and certificates (partnerships, PKCS#12 keystore) | 2 |
| Connectors: an outbox folder per partner, the inbox polled into the intake, results from the tracking table and the MDN folder | 2 |
| Supervision of interrupted and failed sends (rule 3) and purge of stored copies after the archive's retention | 1 |
| End-to-end tests in Compose, with `tools/as2-partner` as the partner | 1 |

### Why not a gateway of our own

Scored on five criteria, 0 to 5:

| Criterion | OpenAS2 | Gateway of our own (from #342) |
| --- | --- | --- |
| Interoperability shown today | 5: no failure against two independent stacks | 2: three variants failed until fixed today |
| Robustness (restart, retries, duplicates) | 4: drains on SIGTERM, resends with the same ID, reports kills; no duplicate check | 2: retries and duplicates in memory only |
| Resources | 2: 280 to 615 MiB, a JVM | 5: a few MiB |
| Upkeep for Libredi | 4: pin and upgrade an image, generate configuration | 2: every partner variant, cryptography and certificate rotation are ours |
| Project risk | 3: active, but one maintainer; GPL in its own container | 4: our code, our pace |
| **Total** | **18 / 25** | **15 / 25** |

The estimate of the work points the same way: about **8 days** to integrate OpenAS2
(image and hardened configuration 2, configuration generated from Libredi's partners 2, folders and
results in the connectors 2, supervision and purge 1, tests in CI 1), against about **25 days** to
make the prototype a gateway (persistent duplicate and retry state, asynchronous MDN retries,
certificate rotation, HTTPS and client certificates, partner variants as they come, a security
review of the cryptography), without the ten years of partners OpenAS2 has met.

## Consequences

- The memory budget of a deployment grows by about 0.5 GiB for the gateway.
- OpenAS2 is upgraded like SFTPGo: a pinned commit, the bench of `infra/as2-eval` run before each
  upgrade, the scans in CI on our image.
- If the single maintainer stops, we can fork it (GPL-3.0) or fall back to the prototype, which the
  bench keeps working.
- [ADR 3](0003-reuse-before-build.md) foresaw OpenAS2 "unless our own service passes the
  interoperability gate": this ADR closes that question in favour of OpenAS2.
- phase2 and mendelson, also named by #167, are not measured yet: the bench can add them as
  stations, before or during M8.
- `infra/as2-eval` stays in the repository as a documented tool. It does not run in the CI of
  pull requests (it needs Docker, about 2 GB and several minutes).
