# AS4 evaluation bench

Two stations of [Holodeck B2B](https://github.com/holodeck-b2b/Holodeck-B2B) 8.1.1 and an
independent one, exchanging signed and encrypted AS4 messages with their receipts, and the failure
cases. It gives measurements to the decision on AS4
([#180](https://github.com/imapanda/libredi/issues/180),
[research](../../docs/research/as4-peppol.md)), as [`infra/as2-eval`](../as2-eval/README.md) did for
AS2.

It is a tool for that decision, **not part of a Libredi deployment**: Libredi has no AS4 transport.
Every service is behind the Compose profile `as4-eval`, and the bench does not run in the CI of pull
requests.

**It has nothing to do with the Peppol Network.** The independent station builds messages in the
shape of the Peppol AS4 profile, because that is what its library does, but the certificates are
made at each run, the identifiers are invented, and no message leaves the bench. Passing it says
nothing about Peppol certification.

## Stations

| Service | Role |
| --- | --- |
| `a`, `b` | Holodeck B2B 8.1.1 (GPL-3.0) from the distribution of its project, checked against its SHA-256 ([Dockerfile](holodeck/Dockerfile)): no image is published upstream. Driven through its folders |
| `partner` | the Python library [`as4`](https://pypi.org/project/as4/) 0.2.0 (Apache-2.0), on lxml and `cryptography`: it shares no code with Holodeck B2B. It also runs a proxy that loses the first receipt, and one limited to 5 MB/s |

[`holodeck/workers.xml`](holodeck/workers.xml) shortens the intervals of Holodeck's workers (1
second instead of 10 to send and to pick up files, 2 instead of 30 to send again), so the times
measured here are not those of its default configuration.

## What it checks

| Phase | Cases |
| --- | --- |
| `interop` | Holodeck to Holodeck both ways, the library to Holodeck, Holodeck to the library: content identical, receipt signed, digests checked |
| `security` | a certificate of another authority, a certificate of another partner, a message encrypted for somebody else, a payload and a header changed in transit, a message without the protections its P-Mode asks for |
| `reliability` | the same message twice, a receipt lost once, a receiver down for a few seconds, a receiver that never comes back |
| `volume` | 1 MiB, 50 MiB, 200 orders, memory |
| `restarts` | the sender, then the receiver, stopped with SIGTERM and SIGKILL in the middle of a 50 MiB transfer |

Each case has an expected outcome, and the command fails when one differs.

## Running it

It needs Docker, Python 3.11 or later, about 2 GB of disk and up to 20 minutes:

```sh
flock /home/ubuntu/.cache/libredi/heavy.lock python3 scripts/bench.py
```

`--only interop security` runs some phases, `--keep` leaves the stations running. The report goes to
`results/report.md` and the logs of the stations to `run/logs.txt`. At the end the containers, the
images, the certificates and the files are removed.
