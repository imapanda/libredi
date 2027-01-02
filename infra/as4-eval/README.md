# AS4 evaluation bench

Two stations of [Holodeck B2B](https://github.com/holodeck-b2b/Holodeck-B2B) 8.1.1 and an
independent one, exchanging signed and encrypted AS4 messages with their receipts, and the failure
cases. It gives measurements to the decision on AS4
([#180](https://github.com/imapanda/libredi/issues/180),
[research](../../docs/research/as4-peppol.md)), as [`infra/as2-eval`](../as2-eval/README.md) did for
AS2.

It is a tool for that decision, **not part of a Libredi deployment**: Libredi has no AS4 transport.
Every service is behind the Compose profile `as4-eval`, on an internal network, and the bench does
not run in the CI of pull requests.

**It has nothing to do with the Peppol Network.** The independent station builds messages in the
shape of the Peppol AS4 profile, because that is what its library does, but the certificates are
made at each run, the identifiers are invented, and no message leaves the bench. Passing it says
nothing about Peppol certification.

## Stations

| Service | Role |
| --- | --- |
| `a`, `b` | Holodeck B2B 8.1.1 (GPL-3.0) from the distribution of its project, checked against its SHA-256 ([Dockerfile](holodeck/Dockerfile)): no image is published upstream. Driven through its folders |
| `partner` | the Python library [`as4`](https://pypi.org/project/as4/) 0.2.0 (Apache-2.0), on lxml and `cryptography`: it shares no code with Holodeck B2B. It also runs a proxy that loses the first receipt, and one limited to 5 MB/s |

Two things differ from Holodeck's default configuration:

- [`holodeck/workers.xml`](holodeck/workers.xml) shortens the intervals of its workers (1 second
  instead of 10 to send and to pick up files, 2 instead of 30 to send again), so the times measured
  here are not those of a default installation;
- the parts of a message are kept on the disk while it is read, by three parameters that
  `conf/holodeckb2b.xml` ships commented out. `--attachments memory` runs it as it ships.

## What it checks

| Phase | Cases |
| --- | --- |
| `interop` | Holodeck to Holodeck both ways, the library to Holodeck, Holodeck to the library: content identical, receipt signed, digests checked |
| `security` | a certificate of another authority, a certificate of another partner, a message encrypted for somebody else, a payload and a header changed in transit, a message without the protections its P-Mode asks for |
| `names` | identifiers made like a path, one of 600 characters, one that another partner has used: no file outside the inbox, and nothing acknowledged that is not delivered |
| `reliability` | the same message twice, a receipt lost once, a receiver down for a few seconds, a receiver that never comes back |
| `volume` | 200 orders, 1, 10 and 50 MiB, memory and processor time |
| `restarts` | the sender, then the receiver, stopped with SIGTERM and SIGKILL in the middle of a 50 MiB transfer |

Each case has an expected outcome, and the command fails when one differs. `security` and `names`
begin or end with a message that must pass, so that a station refusing everything is seen. The gaps
described below are known: they are reported without failing it.

**What is not here**: receipts that are wrong, and requests made to exhaust a station. A gateway has
to be tested for both before it faces a partner
([the rules](https://github.com/imapanda/libredi/pull/710)); what such tests show of a product that
others run concerns its authors first, so neither the cases nor an outcome are published here.

## Results

On 2027-01-02, on a shared machine under heavy load ([output](results/2027-01-02.md)), with a heap of
1,024 MB. What Holodeck B2B 8.1.1 did:

- **Exchanges**: signed and encrypted, between its own stations and, both ways, with the independent
  library; the receipts were signed and held the right digests.
- **Refusals**, each with an ebMS error and nothing delivered: a certificate of another authority, a
  message encrypted for somebody else, a payload or a header changed in transit, a message with no
  protection, an unsigned message.
- **Names**: an identifier made like a path stayed in the inbox. One of 600 characters was neither
  delivered nor acknowledged: the connection is closed without an answer.
- **Reliability**: a message received twice was delivered once and acknowledged twice; a lost
  receipt and a receiver stopped for a few seconds ended in one delivery; a receiver that never came
  back was reported to the application (`EBMS:0301`). 200 orders arrived exactly once.
- **Large messages cost the receiver much more than in proportion**: 6 seconds of processor time for
  10 MiB, 94 for 50 MiB (the sender: 1 and 2). The cause was not looked for. With a heap of 512 MB,
  50 MiB took longer than the 2 minutes its sender waited, and with the parts kept in memory and
  384 MB it did not pass at all.
- **Memory**: 307 MiB at rest, 1.25 GiB for the receiver after 50 MiB.

Five things it does not do. A gateway has to add them:

- **It does not tie a signature to the partner it names.** A message that named one partner, signed
  with the certificate of another partner of the same authority, was accepted. Its P-Mode schema
  says so: for incoming messages, validation "is based on the information provided in the message
  itself"; the certificate given in the P-Mode serves to send.
- **It does not require encryption.** A signed message in clear was accepted although the P-Mode
  sets an encryption. Only the signature has a policy check, as its changelog says.
- **It recognises a duplicate by its identifier alone**, as the standard has it (AS4 §3.2). A new
  message under an identifier that another partner had used was acknowledged and not delivered. Its
  sender believes it has arrived.
- **It does not send again what a stop cut off.** A transfer of 50 MiB, cut by
  a stop of its sender (SIGTERM, then SIGKILL), was not sent again in the two minutes that followed
  the restart, and no error was reported.
- **It sends one message at a time** as it ships: one for another partner waited 107 seconds while the
  station waited for the receipt of a large one. An attribute of its worker, `concurrent`, changes
  that; the bench sets it to 4.

## Running it

It needs Docker, Python 3.11 or later, about 2 GB of disk and about 20 minutes:

```sh
AS4_HEAP=1024m flock /home/ubuntu/.cache/libredi/heavy.lock python3 scripts/bench.py
```

The lock is for a machine that several sessions share; leave it out elsewhere. `--only interop
security` runs some phases, `--keep` leaves the stations running, and `AS4_HEAP` sets the heap of
Holodeck's stations (512 MB unless told otherwise). The report goes to `results/report.md` and the
logs of the stations to `run/logs.txt`, neither of them committed. At the end the containers, the
images, the certificates and the files are removed.
