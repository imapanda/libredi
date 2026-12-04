# AS2 evaluation bench

The test bench behind [ADR 13](../../docs/adr/0013-as2-gateway.md): OpenAS2 against the AS2
prototype of Libredi (#342) and against OpenSSL, in both directions, with large files,
restarts and resource sampling. It is a tool for that decision and for each upgrade of
OpenAS2, not part of a Libredi deployment.

Only test certificates, made by `scripts/setup.sh` at each run, and synthetic files are used.
Never put a partner's certificate or file here.

## Stations

| Service | Role |
| --- | --- |
| `oas2` | OpenAS2 4.15.0, station `LIBREDI`, built from its tagged commit ([Dockerfile](openas2/Dockerfile)): no image is published upstream |
| `gosync`, `goasync`, `gosyncz`, `goasyncz` | the Go prototype (`cmd/as2-interop` of #342), one station per variant: synchronous or asynchronous MDN, with or without compression |
| `goslow` | a Go station reached through a proxy limited to 5 MB/s, to stop OpenAS2 in the middle of a 50 MB transfer |
| `tools` | the OpenSSL partner (`openssl cms`, curl), a server that stores what OpenAS2 sends it, and the slow proxies |

Alpine's OpenSSL is built without zlib, so compression on the OpenSSL side is done by
[`tools/cmszlib.py`](tools/cmszlib.py) (RFC 3274); signatures and encryption are `openssl cms`
only. [`tools/smimesplit.py`](tools/smimesplit.py) splits a `multipart/signed` body so that
OpenSSL can check a binary signature.

## Running it

Build the Go station from the branch of #342, then run everything:

```sh
git worktree add /tmp/as2-spike origin/claude/as2-spike
(cd /tmp/as2-spike/services/connectors && CGO_ENABLED=0 go build -o "$OLDPWD/run/bin/as2-interop" ./cmd/as2-interop)
flock /home/ubuntu/.cache/libredi/heavy.lock sh scripts/run-all.sh
```

`scripts/run-all.sh` builds the images, makes the certificates and configuration
(`scripts/setup.sh`, `scripts/partnerships.sh`, `config/openas2.properties`), runs the
interoperability, security, 50 MB and restart tests, and removes the containers and images at
the end. Each script can also be run on its own: see the comment at its top.

`results/` holds the measurements of 2026-12-04 that ADR 13 reports.
