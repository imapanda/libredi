# AS2 test partner

An AS2 (RFC 4130) station written in Go, independent of OpenAS2, to test Libredi's AS2 gateway
(ADR 13, `docs/adr/0013-as2-gateway.md`: OpenAS2) from the outside: it sends and receives
messages signed and encrypted, optionally compressed, with synchronous or asynchronous signed
MDNs whose MIC it checks. It is a **test tool**: it is not part of any Libredi service or image,
and it holds no partner's data. It is also the starting point named by ADR 13 should Libredi ever
need its own gateway.

It started as the prototype of the M8 spike ([research](../../docs/research/as2-spike.md));
the interoperability bench `infra/as2-eval` runs it against OpenAS2 and OpenSSL.

## Use

```sh
CGO_ENABLED=0 go build -o as2-partner .
./as2-partner -self PARTNER -cert partner.pem -key partner.key \
  -partner LIBREDI,http://as2-gateway:10080,libredi.pem,http://as2-gateway:10081 \
  -async-url http://as2-partner:8081/ -out /data/in
```

- `-listen` (`:8080`) receives AS2 messages; `-mdn-listen` (`:8081`) takes asynchronous MDNs.
- `-control` (`:8082`) sends on request:
  `POST /send?partner=LIBREDI&file=/path&n=1&async=1&compress=1&contentType=application/EDIFACT`
  answers one JSON line per message (its Message-ID, the MDN's disposition, any error, the time).
- Every request received, delivery and asynchronous MDN is logged as a JSON line on stdout, so a
  test can count deliveries and duplicates.
- Certificates and keys are PEM (the key in PKCS#8); use test certificates only.

## What it accepts

Signed and encrypted messages only (AES-CBC; SHA-256 signatures), with the partner's certificate
pinned; signatures in base64 or binary, with or without the signer's certificate; compressed data
in DER or BER, before or after signing. Duplicates are detected by Message-ID, in memory.

## Tests

```sh
go vet ./... && go test -race ./...
```

Some tests use the `openssl` command when it is installed, to check what the partner writes.
CI runs them when this folder changes.
