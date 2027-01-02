# AS2 gateway

The image of Libredi's `as2-gateway`: [OpenAS2](https://github.com/OpenAS2/OpenAs2App) 4.15.0,
built from its tagged commit, with a configuration of our own, modules that connect it to the
connectors and keep it standing under load, and two small patches. Why OpenAS2, and under which
rules: [ADR 13](../../docs/adr/0013-as2-gateway.md). What proves that it holds them: the
[matrix](../as2-eval/README.md), run on this image.

The gateway signs, encrypts, sends, receives and answers receipts. It knows nothing else: it has no
database, no API, no way to the Internet, and keeps no message once the connectors have it.

## What is ours

| Path | What it does |
| --- | --- |
| `config/config.xml` | The whole configuration. What it does not name is off: the REST API, the console, the tracking database, the mails |
| `entrypoint.sh` | Waits for the partners and certificates the connectors write, hands over each new version while the gateway runs |
| `configuration/` | Checks a version (each certificate a partner names is there, each key is the one of its certificate) and makes the PKCS#12 keystore, with the JDK alone. A version that is refused is not used: the one before stays |
| `modules/` | See below |
| `patches/` | `0001`: what a message may expand to, a look at it before it is read, how long a partner's answer may be, no redirection. `0002`: a receipt is looked up when it is signed, and by a name of ours only; a failure says its cause |

| Module | What it sees to |
| --- | --- |
| `MessageReceiverModule`, `ReceiptReceiverModule`, `Front` | A request is read whole to the disk, within limits of size, time and number, before OpenAS2 gets it |
| `Shape` | A content made of thousands of tiny parts, headers or elements, which would take many times its size in memory, is refused before it is read |
| `Room` | Messages take turns when the heap has no room for them, each direction on its own |
| `Certificates` | The certificates are replaced all at once: a message that comes in while a partner is added finds its own |
| `InboxModule` | A received message is on the disk, under a name of ours, before its receipt is sent |
| `RelayedMdnModule` | Asynchronous receipts are on the disk before the partner's request is answered, and leave through the connectors |
| `OutboxModule`, `OutcomeModule`, `Deliveries` | Each file handed over ends with an outcome and its cause, also when OpenAS2 says nothing or the disk is full |
| `ReceiptModule` | A receipt counts when it is signed, holds the MIC and the disposition, names the message and comes from its partner |
| `ResendModule` | What is sent again, and the receipts to send: sixteen of each at once, so that one partner that does not answer holds nobody back. A receipt is tried ten times in four hours |

The image leaves out the libraries of what is off (the REST API, the JMS poller, the databases):
`scripts/scan-image.sh as2-gateway` scans what is left, in CI.

## The folders

The connectors and the gateway share two folders and nothing else. Every file appears whole, by a
rename, and what starts with a dot is still being written. Both run under **the same user**: what
one writes is for its owner only, and the gateway renames the files it takes.

| Path | Written by | Content |
| --- | --- | --- |
| `/run/as2/current` | connectors | The name of the version of the configuration to use |
| `/run/as2/<version>/partnerships.xml` | connectors | The partners, in the format of OpenAS2 |
| `/run/as2/<version>/certificates/` | connectors | `<alias>.pem`, with `<alias>.key` for our own. An alias never changes its certificate. In memory (tmpfs): a private key never reaches a disk |
| `/var/lib/libredi/as2/outbox/<endpoint>/<delivery>\|<file name>` | connectors | A file to send. `<delivery>` is 32 hexadecimal digits, the Message-ID at every attempt |
| `/var/lib/libredi/as2/outcomes/<delivery>.json` | gateway | `outcome` (`delivered`, `failed`, `interrupted`, or null while it lasts), its cause (`detail`), the last `step`, the receipt (`disposition`, `mic`, `receiptProblem`). Every delivery ends with an outcome. The connectors remove the file before they hand the same delivery over again |
| `/var/lib/libredi/as2/inbox/<endpoint>/<random>.data`, `.json` | gateway | A received content, then what its message said (`messageId`, `fileName`, `contentType`, `sha256`, `size`, the certificates used). Both are on the disk before the receipt is sent. What the message said is the partner's word: no name of a file is made of it. A partner may send a message twice: the connectors tell by `sha256` |
| `/var/lib/libredi/as2/state/` | gateway | Messages being sent or waiting for an asynchronous receipt, and receipts to send. A replica that only receives has its own, `state-<host name>` |

## Settings

| Variable | Default | |
| --- | --- | --- |
| `AS2_MAX_BYTES` | 73400320 | The largest request, and the largest content once expanded: 70 MiB, room for 50 MiB in base64 |
| `AS2_MAX_FILE_BYTES` | 52428800 | The largest file Libredi records: 50 MiB. A larger one, or an empty one, gets a negative receipt, as the partner must not hold the proof of a file we do not have |
| `AS2_HEAP` | `768m` | At least 64 MiB and ten times `AS2_MAX_BYTES`: a content takes up to six times its size when it is received and four when it is sent, and each direction has its part. The gateway does not start with less |
| `AS2_MIN_FREE_BYTES` | four times `AS2_MAX_BYTES` | With less than this free on the disk, requests get HTTP 503: the partner sends again later |
| `AS2_RECEIPT_WAIT_SECONDS` | 3600 | How long an asynchronous receipt is waited for |
| `AS2_RESEND_SECONDS` | 30 | The wait before the one second try of the gateway; the connectors make the next ones |
| `AS2_SENDS` | `true` | `false` for a replica that only receives: any number receive, one sends |
| `LOG_LEVEL` | `INFO` | The log is JSON, on the standard output |

What a container needs: a tmpfs on `/tmp`, where the private keys are (the gateway does not start
without it); 768 MiB more than the heap; 35 seconds to stop, as it ends what it is sending; and,
with hundreds of partners, a limit of processes that allows three threads for each.

Ports: 10080 (messages), 10081 (asynchronous receipts, of the replica that sends), both for the
reverse proxy only, and 10099 on the loopback for the health check. Publish none of them.

## Licence

OpenAS2 is under the GPL-3.0, and so are `modules/` and `patches/`, which are linked with it
([LICENSE](LICENSE)). The other files are Libredi's (AGPL-3.0). The gateway runs in its own
container, and no service of Libredi is linked with it.
