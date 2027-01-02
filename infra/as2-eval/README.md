# AS2 test bench

The bench behind [ADR 13](../../docs/adr/0013-as2-gateway.md): the AS2 gateway of Libredi
([`infra/as2-gateway`](../as2-gateway/README.md), OpenAS2 as Libredi builds and sets it) against
four partners that share no code with it, and against a partner that breaks the rules one at a
time. It is a tool for that decision and for each upgrade of OpenAS2, not part of a Libredi
deployment.

Only test certificates, made by `scripts/setup.sh`, and synthetic files are used. Never put a
partner's certificate or file here.

## The interoperability matrix

`matrix.py` builds the stations, makes the certificates and the configuration, runs every case,
writes a report and removes its containers. Its exit code is 1 when a case does not end as
expected. It needs Docker, Python 3, about 4 GB of disk and ten minutes:

```sh
(cd ../../tools/as2-partner && CGO_ENABLED=0 go build -o "$OLDPWD/run/bin/as2-partner" .)
python3 matrix.py                          # every station; the report is run/matrix.md
python3 matrix.py --stations openssl,go    # some of them
```

[`results/matrix.md`](results/matrix.md) is the report of the last full run. What it covers:

- with each partner, both ways: signed (SHA-256) and encrypted (AES-256-CBC) messages, compressed or
  not, with a synchronous and an asynchronous signed MDN whose MIC is checked, and a 50 MB file; the
  content is compared by its SHA-256;
- messages the gateway must refuse, and store nothing of: not signed, signed with another key or
  with an expired certificate, changed after the signature, encrypted to another certificate, from
  or to an unknown station, over the limit once announced or once expanded; and those it must take:
  both certificates of a rotation, on either side, a message compressed after its signature, an old
  station on SHA-1 and 3DES, a Message-ID made like a path, of which no file takes the name;
- receipts that must not count as a delivery: not signed, without a MIC, with another MIC, without a
  disposition, naming another message, signed with another key or an expired certificate, negative,
  none at all (synchronous or asynchronous), lost on their way, HTTP errors, nobody there;
- more than the gateway has memory for: ten files of 50 MB at once, both ways, connections that
  announce a body and send nothing, headers without an end, a body that comes too slowly, 60 MB of
  the smallest parts, headers or elements there are;
- what OpenAS2 says nothing of: a partner without an address, an endpoint without a partner, a
  configuration that lacks one of its certificates, a new configuration while files wait, or while
  messages come in;
- replicas that only receive, one of them with a disk that is nearly full;
- the gateway stopped (SIGTERM, SIGKILL) in the middle of a 50 MB transfer, both ways.

A case that expects a failed delivery names its cause, and checks that the partner had the message:
a station that is down does not pass for a refusal. A new version of OpenAS2 is taken once the
matrix passes on it.

The CI runs it with the stations `openssl`, `go` and `phase2` when this folder, the gateway or the
Go station changes (job "AS2 interoperability matrix"). `mendelson` is left to the runs by hand:
its archive comes from SourceForge at each build.

## Stations

| Service | What it is | Licence |
| --- | --- | --- |
| `as2-gateway` | The image of `infra/as2-gateway`, station `LIBREDI`, locked down as a deployment runs it | GPL-3.0 (OpenAS2) |
| `gosync`, `goasync`, `gosyncz`, `goasyncz` | the AS2 test partner of Libredi (`tools/as2-partner`), one station per variant: synchronous or asynchronous MDN (`a`), compressed or not (`z`) | AGPL-3.0 |
| `phase2`, `phase2a`, `phase2z`, `phase2az` | phase2 6.3.2 (formerly as2-lib) from Maven Central, with a small station around it ([phase2](phase2)) | BSD-2-Clause and Apache-2.0 |
| `mendelson`, `mendelsona`, `mendelsonz`, `mendelsonaz` | mendelson opensource AS2 1.1 b69, the community edition, unmodified and configured through its database ([mendelson](mendelson)) | GPL-2.0 |
| `tools` | the OpenSSL partner: messages and MDNs made and read by `openssl cms` alone (`tools/as2kit.py`, `as2send.py`, `receipts.py`), a server that stores what the gateway sends it (`capture.py`), slow proxies, and the relay that stands for the connectors (`relay.py`) | Apache-2.0 (OpenSSL) |
| `goslow` | a Go station reached through a proxy limited to 5 MB/s, to stop the gateway in the middle of a 50 MB transfer | AGPL-3.0 |

Each station runs in its own container, built on the machine that runs the bench and published
nowhere; none of them is linked with Libredi's code. All were downloaded without an account and
without accepting a licence.

Alpine's OpenSSL is built without zlib, so compression on the OpenSSL side is done by
[`tools/cmszlib.py`](tools/cmszlib.py) (RFC 3274). [`tools/smimesplit.py`](tools/smimesplit.py)
splits a `multipart/signed` body so that OpenSSL can check a binary signature.
