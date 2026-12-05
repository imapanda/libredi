# AS2 evaluation bench

The test bench behind [ADR 13](../../docs/adr/0013-as2-gateway.md): OpenAS2 against the AS2
test partner of Libredi (`tools/as2-partner`, from #342) and against OpenSSL, in both
directions, with large files, restarts and resource sampling. It is a tool for that decision
and for each upgrade of OpenAS2, not part of a Libredi deployment, and it does not run in the
CI of pull requests: it needs Docker, about 2 GB of disk and several minutes.

Only test certificates, made by `scripts/setup.sh` at each run, and synthetic files are used.
Never put a partner's certificate or file here.

## Stations

| Service | Role |
| --- | --- |
| `oas2` | OpenAS2 4.15.0, station `LIBREDI`, built from its tagged commit ([Dockerfile](openas2/Dockerfile)): no image is published upstream |
| `gosync`, `goasync`, `gosyncz`, `goasyncz` | the AS2 test partner (`tools/as2-partner`), one station per variant: synchronous or asynchronous MDN, with or without compression |
| `goslow` | a Go station reached through a proxy limited to 5 MB/s, to stop OpenAS2 in the middle of a 50 MB transfer |
| `tools` | the OpenSSL partner (`openssl cms`, curl), a server that stores what OpenAS2 sends it, and the slow proxies |

Alpine's OpenSSL is built without zlib, so compression on the OpenSSL side is done by
[`tools/cmszlib.py`](tools/cmszlib.py) (RFC 3274); signatures and encryption are `openssl cms`
only. [`tools/smimesplit.py`](tools/smimesplit.py) splits a `multipart/signed` body so that
OpenSSL can check a binary signature.

## Running it

Build the Go station, then run everything:

```sh
(cd ../../tools/as2-partner && CGO_ENABLED=0 go build -o "$OLDPWD/run/bin/as2-partner" .)
flock /home/ubuntu/.cache/libredi/heavy.lock sh scripts/run-all.sh
```

`scripts/run-all.sh` builds the images, makes the certificates and configuration
(`scripts/setup.sh`, `scripts/partnerships.sh`, `config/openas2.properties`), runs the
interoperability, security, 50 MB and restart tests, and removes the containers and images at
the end. Each script can also be run on its own: see the comment at its top.

`results/` holds the measurements of 2026-12-04 that ADR 13 reports.
