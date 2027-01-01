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

Each case has an expected outcome, and the command fails when one differs. The two gaps described
below are known: they are reported without failing it.

## Results

One run, on 2027-01-01 ([output](results/2027-01-01.md)). **The corrected script has not been run
since**: what is marked "to run again" is not known.

What Holodeck B2B 8.1.1 did:

- **Exchanges**: signed and encrypted, both ways between two stations, and from the independent
  library, which checked the receipt's signature and digests.
- **Refusals**, each with an ebMS error and nothing delivered: a certificate of another authority, a
  message encrypted for somebody else, a payload or a header changed in transit, a message with no
  protection, an unsigned message.
- **Reliability**: a message received twice was delivered once and acknowledged twice; a lost
  receipt and a receiver stopped for a few seconds ended in one delivery; a receiver that never came
  back was reported to the application (`EBMS:0301`).
- **200 orders** delivered exactly once in 96 s. The time means little: the machine was loaded, and
  a 50 MiB message was being sent again at the same moment.
- **Memory**: 326 MiB at rest.

Two things it does not do, and that its documentation says (the comments of its P-Mode schema). A
gateway has to add them:

- **It does not tie a signature to the partner it names.** A message that named one partner, signed
  with the certificate of another partner of the same authority, was accepted. For incoming
  messages, the schema says, validation "is based on the information provided in the message
  itself"; the certificate given in the P-Mode serves to send.
- **It does not require encryption.** A signed message in clear was accepted although the P-Mode
  sets an encryption. Only the signature has a policy check.

What this run does **not** tell:

- **50 MiB**: the receiver ran out of memory with the heap of 384 MB that this bench sets, and that
  OpenAS2 uses by default. Holodeck's own default was not tried, nor the heap it would need. To run
  again with `AS4_HEAP=1024m`.
- **Restarts during a transfer**: the two lines of the output mean nothing, because the same 50 MiB
  could not pass without a restart either. The script now checks that first. To run again.
- **Holodeck B2B to the library**: refused, most likely because of a setting missing in our P-Mode
  (how the encryption key is referred to), now added. To run again.

## Running it

It needs Docker, Python 3.11 or later, about 2 GB of disk and up to 20 minutes:

```sh
flock /home/ubuntu/.cache/libredi/heavy.lock python3 scripts/bench.py
```

`--only interop security` runs some phases, `--keep` leaves the stations running. The report goes to
`results/report.md` (not committed) and the logs of the stations to `run/logs.txt`. At the end the
containers, the images, the certificates and the files are removed.
