# AS2 gateway

The image of Libredi's `as2-gateway`: [OpenAS2](https://github.com/OpenAS2/OpenAs2App) 4.15.0,
built from its tagged commit, with a configuration of our own and four small modules that connect
it to the connectors. Why OpenAS2, and under which rules: [ADR
13](../../docs/adr/0013-as2-gateway.md). What proves that it holds them: the
[matrix](../as2-eval/README.md), run on this image.

The gateway signs, encrypts, sends, receives and answers receipts. It knows nothing else: it has no
database, no API, no way to the Internet, and keeps no message once the connectors have it.

## What is ours

| Path | What it does |
| --- | --- |
| `config/config.xml` | The whole configuration. What it does not name is off: the REST API, the console, the tracking database, the mails |
| `entrypoint.sh` | Waits for the partners and certificates the connectors write, makes the keystore, hands over each new version while the gateway runs |
| `keystore/` | The PKCS#12 keystore from PEM files, with the JDK alone |
| `modules/` | `InboxModule`: a received message on the disk, under a name of ours, before its receipt is sent. `ReceiptModule`: a receipt counts when it is signed, holds the MIC and names the message. `OutcomeModule`: what became of each delivery, and the ones a stop cut off. `RelayedMdnModule`: asynchronous receipts leave through the connectors |
| `patches/` | The size of a request, and what it expands to, refused before memory is taken for them |

The image leaves out the libraries of what is off (the REST API, the JMS poller, the databases):
`scripts/scan-image.sh as2-gateway` scans what is left, in CI.

## The folders

The connectors and the gateway share two folders and nothing else. Every file appears whole, by a
rename, and what starts with a dot is still being written.

| Path | Written by | Content |
| --- | --- | --- |
| `/run/as2/current` | connectors | The name of the version of the configuration to use |
| `/run/as2/<version>/partnerships.xml` | connectors | The partners, in the format of OpenAS2 |
| `/run/as2/<version>/certificates/` | connectors | `<alias>.pem`, with `<alias>.key` for our own. An alias never changes its certificate. In memory (tmpfs): a private key never reaches a disk |
| `/var/lib/libredi/as2/outbox/<endpoint>/<delivery>\|<file name>` | connectors | A file to send. `<delivery>` is 32 hexadecimal digits, the Message-ID at every attempt |
| `/var/lib/libredi/as2/outcomes/<delivery>.json` | gateway | `outcome` (`delivered`, `failed`, `interrupted`, or null while it lasts), the last `step`, the receipt (`disposition`, `mic`, `receiptProblem`) |
| `/var/lib/libredi/as2/inbox/<endpoint>/<random>.data`, `.json` | gateway | A received content, then what its message said (`messageId`, `fileName`, `contentType`, `sha256`, `size`, the certificates used). Both are on the disk before the receipt is sent |
| `/var/lib/libredi/as2/state/` | gateway | Messages being sent or waiting for an asynchronous receipt |

## Settings

| Variable | Default | |
| --- | --- | --- |
| `AS2_MAX_BYTES` | 104857600 | The largest request, and the largest content once expanded |
| `AS2_HEAP` | `512m` | A message is in memory while it is handled, a few times its size |
| `AS2_RECEIPT_WAIT_SECONDS` | 3600 | How long an asynchronous receipt is waited for |
| `AS2_RESEND_SECONDS` | 30 | The wait before the one second try of the gateway; the connectors make the next ones |
| `AS2_SENDS` | `true` | `false` for a replica that only receives: any number receive, one sends |
| `LOG_LEVEL` | `INFO` | The log is JSON, on the standard output |

Ports: 10080 (messages), 10081 (asynchronous receipts), both for the reverse proxy only, and 10099
on the loopback for the health check. Publish none of them.

## Licence

OpenAS2 is under the GPL-3.0, and so are `modules/` and `patches/`, which are linked with it
([LICENSE](LICENSE)). The other files are Libredi's (AGPL-3.0). The gateway runs in its own
container, and no service of Libredi is linked with it.
