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
| `a`, `b` | Holodeck B2B 8.1.1 (GPL-3.0) from the distribution of its project, checked against its SHA-256 ([Dockerfile](holodeck/Dockerfile)): we found no image published by its project. Driven through its folders |
| `partner` | the Python library [`as4`](https://pypi.org/project/as4/) 0.2.0 (Apache-2.0), on lxml and `cryptography`: it shares no code with Holodeck B2B. It also runs a proxy that loses the first receipt, and one limited to 2 MB/s |

Three things differ from Holodeck's default configuration:

- [`holodeck/workers.xml`](holodeck/workers.xml) shortens the intervals of its workers (1 second
  instead of 10 to send and to pick up files, 2 instead of 30 to send again), so the times measured
  here are not those of a default installation;
- the same file lets it send four messages at once instead of one;
- the parts of a message are kept on the disk while it is read, by three parameters that
  `conf/holodeckb2b.xml` ships commented out. `--attachments memory` runs it as it ships.

## What it checks

| Phase | Cases |
| --- | --- |
| `interop` | Holodeck to Holodeck both ways, the library to Holodeck, Holodeck to the library: content identical, receipt signed, digests checked |
| `security` | a certificate of another authority, a certificate of another partner, a message encrypted for somebody else, a payload and a header changed in transit, a message without the protections its P-Mode asks for |
| `names` | identifiers made like a path, one of 600 characters, one that another partner has used: no file outside the inbox, and nothing acknowledged that is not delivered |
| `reliability` | the same message twice, a receipt lost once, a receiver down for a few seconds, a receiver that never comes back, a partner that does not answer while another is served |
| `volume` | 200 orders, 1, 10 and 50 MiB, memory and processor time |
| `restarts` | the sender, then the receiver, stopped with SIGTERM and SIGKILL in the middle of a 50 MiB transfer |

Each case has an expected outcome, and the command fails when one differs. `security` and `names`
begin or end with a message that must pass, so that a station refusing everything is seen. The gaps
described below are known: they are reported without failing it.

**What is not here**: receipts that are wrong, and requests made to exhaust a station. A gateway has
to be tested for both before it faces a partner ([the
rules](https://github.com/imapanda/libredi/pull/710)). What such tests find in software that other
people run is for its authors to hear first, so neither the cases nor the outcomes are here.

## Results

On 2027-01-02, on a shared machine under heavy load ([output](results/2027-01-02.md)), with a heap
of 1,024 MB. What Holodeck B2B 8.1.1 did:

- **Exchanges**: signed and encrypted, between its own stations and, both ways, with the independent
  library. The library checked the receipts it got: signed, with the right digests.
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

**Not run yet in their present form**: the phase `restarts` (a stopped receiver is not known at all)
and the last case of `reliability`, a partner that does not answer. The output has no line for them.

Five things it does not do. A gateway has to add them:

- **It does not tie a signature to the partner it names.** A message that named one partner, signed
  with the certificate of another partner of the same authority, was accepted. The schema of its
  P-Modes says that for an incoming message the validation "is based on the information provided in
  the message itself"; the certificate given in the P-Mode serves to send.
- **It does not require encryption.** A signed message in clear was accepted although the P-Mode
  sets an encryption. Its changelog lists a policy check for the signature, and none for encryption.
- **It recognises a duplicate by its identifier, whoever sent the first message.** The standard asks
  for detection on that identifier (AS4 §3.2). A new message under an identifier that another
  partner had used was acknowledged and not delivered: its sender believes it has arrived.
- **It does not send again what a stop cut off.** In a run of the previous version of the script, a
  transfer of 50 MiB was cut by stopping its sender, once with SIGTERM and once with SIGKILL. The
  message was not sent again in the two minutes that followed the restart, and no error was
  reported.
- **It sends one message at a time** as it ships: one for another partner waited 107 seconds while
  the station waited for the receipt of a large one. An attribute of its worker, `concurrent`,
  changes that; the bench sets it to 4.

## Running it

It needs Docker, Python 3.11 or later, about 2 GB of disk and about 20 minutes:

```sh
flock /home/ubuntu/.cache/libredi/heavy.lock python3 scripts/bench.py
```

The lock is for a machine that several sessions share; leave it out elsewhere. `--only interop
security` runs some phases, `--keep` leaves the stations running, and `AS4_HEAP` sets the heap of
Holodeck's stations (`1024m` unless told otherwise). The report goes to `results/report.md` and the
logs of the stations to `run/logs.txt`, neither of them committed. At the end the containers, the
images, the certificates and the files are removed.
