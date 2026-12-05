# AS2 spike: a Go prototype

Status: **decided**. ADR 13 (`docs/adr/0013-as2-gateway.md`) chose OpenAS2 as the AS2 gateway,
on the measurements of the bench `infra/as2-eval`. The prototype described here moved to
[`tools/as2-partner`](../../tools/as2-partner/README.md), where it is kept as an independent AS2
partner for the end-to-end tests of the OpenAS2 integration, and as the fallback ADR 13 names.
This page keeps the record of the spike as it was written.

ADR 3 speaks of "our own TypeScript service"; ADR 10 leaves the language open ("our own
(TypeScript or Go) or OpenAS2"). This prototype is in Go, next to the other transports of
`services/connectors`, because its S/MIME and HTTP pieces are the same kind of code. If the
gate passes, where the gateway lives is part of the decision.

## What the prototype does

`tools/as2-partner/as2` (then `services/connectors/internal/as2`), about 950 lines with its tests:

| RFC 4130 feature | Done |
| --- | --- |
| Sending over HTTP with the AS2 headers (`AS2-Version: 1.2`, `AS2-From`, `AS2-To` quoted when they contain spaces, `Message-ID`, `Disposition-Notification-To`, `-Options`) | yes |
| Content as a MIME entity, signed (`multipart/signed`, detached PKCS#7, SHA-256), then encrypted (`application/pkcs7-mime`, enveloped data, AES-256-CBC), binary over HTTP | yes |
| Receiving: decryption, signature checked against the partner's **pinned** certificate, content and file name extracted (binary or base64 transfer encoding) | yes |
| MIC (`Received-Content-MIC`): SHA-256 of the signed entity, headers and body, as received | yes |
| Synchronous MDN (`multipart/report`, `message/disposition-notification`), signed when the sender asks for it; the sender checks its signature, its `Original-Message-ID`, its disposition and its MIC | yes |
| Dispositions: `processed`, `processed/warning: duplicate-document`, `processed/error:` `decryption-failed`, `authentication-failed`, `integrity-check-failed`, `insufficient-message-security`, `unexpected-processing-error` | yes |
| Duplicates by `Message-ID` per partner: delivered once, acknowledged again | yes, in memory |
| Unknown `AS2-From` or `AS2-To`: refused with 403 and no MDN | yes |
| Compression (RFC 5402): CMS compressed data with zlib (RFC 3274), before signing when sending (the MIC then covers the compressed entity), before or after signing when receiving, capped at 200 MiB once expanded | yes |
| Asynchronous MDN (`Receipt-Delivery-Option`): the receiver answers 200 at once and posts the signed MDN later with retries; the sender's receipt handler checks it against the pending message | yes, pending messages in memory |

Cryptography: `go.mozilla.org/pkcs7` v0.10.0 (MIT), the PKCS#7/CMS library most Go S/MIME
code uses, maintained by Mozilla, with SHA-256 signatures and AES-CBC and AES-GCM
enveloped data. The alternative fork `github.com/smallstep/pkcs7` (MIT) has the same API.

## How it was tested

No Docker tonight, so not against OpenAS2 yet. RFC 4130 publishes no test vectors, and
Drummond's AS2 test suites are not public. Instead:

- **Itself**, over HTTP: a message sent and acknowledged with a signed MDN whose MIC
  matches; a duplicate delivered once and acknowledged as `duplicate-document`; a
  signature made with another key (`authentication-failed`); damaged ciphertext
  (`decryption-failed` or `integrity-check-failed`, depending on what breaks); a message
  not encrypted (`insufficient-message-security`); an unknown partner (403); an MDN with
  the wrong MIC refused by the sender.
- **OpenSSL, an independent S/MIME implementation**, both ways (the tests run where
  `openssl` is installed, which includes the CI runners): `openssl smime -decrypt` and
  `-verify` read what the prototype sends; the prototype receives, verifies and
  acknowledges a message that `openssl smime -sign -binary -md sha256` then
  `-encrypt -aes256` produced. OpenSSL's `asn1parse` reads the CMS structure of the
  compressed data (compressed-data content type, zlib algorithm); this OpenSSL build has
  no zlib, so the compressed content itself is checked by the prototype's own round trip
  and through the AS2 exchange, compressed before and after signing.
- **Asynchronous MDN**: delivered to the receipt handler, verified and matched; the URL
  named by the message is never contacted (the MDN goes to the URL configured for the
  partner), and without one the failure is reported rather than sent anywhere.

## What is left before the interop test

- **Asynchronous MDN in production form**: pending messages and MDNs to send in the
  database, so that a restart loses neither, and a retry schedule shared by replicas.
- **Algorithm choice per partner**: SHA-1 and 3DES for old stations, SHA-384/512, and the
  `micalg` the sender asks for; the prototype signs SHA-256 and encrypts AES-256-CBC only.
- **Unsigned or unencrypted messages** when a partner agreement allows them; the
  prototype requires both.
- **Content-Transfer-Encoding** of the signed entity: some stations base64 the content;
  receiving handles it, sending always uses binary.
- **Certificates**: chains to a CA rather than pinned self-signed certificates, rollover
  with two certificates per partner, and keys in the database (#168).
- **State**: duplicates and MDNs in PostgreSQL so that receivers stay stateless, with N
  replicas behind a load balancer.
- **The interop matrix itself**: OpenAS2, phase2 and mendelson in Compose, both
  directions, each feature above, automated in CI (#167).

## Risks

- **Asynchronous MDN URLs**: RFC 4130 lets the message name where its MDN goes. Posting
  there would let anyone who can send a message make the gateway call any address
  (server-side request forgery). The prototype only posts to the URL configured for the
  partner; some stations may expect the URL of the message to be honoured.

- **The gateway's security would rest on a small PKCS#7 library.** State on 2026-12-01:
  `go.mozilla.org/pkcs7` (repository `mozilla-services/pkcs7`, MIT, not archived) released
  v0.10.0 on 2026-07-21 after v0.9.0 on 2024-09-04: slow, irregular releases, a few
  maintainers, 3 open issues. The fork `github.com/smallstep/pkcs7` (MIT, not archived)
  released v0.2.3 on 2026-07-29, has commits in November 2026, and is used by step-ca;
  13 open issues. Neither has had an independent security audit that we know of. The
  standard library has no CMS package. Before a production gateway: pin the version,
  follow both projects' security advisories, and decide whether to switch to the more
  active fork or vendor the small part used (sign, verify, envelope, decrypt) under test.
- **The pkcs7 library keeps the content cipher in a global variable**, DES by default; the
  prototype sets AES-256-CBC under a lock before each encryption. A library with an
  explicit option, or a small wrapper of our own, would be safer in a service.
- **S/MIME canonicalisation**: signatures are over exact bytes. Stations differ on line
  endings, header folding and transfer encodings; the OpenSSL tests cover the common
  binary case only. This is where interop usually fails, and what the matrix must test.
- **MIC rules** differ between implementations when a message is not signed (MIC over the
  content only) or uses another `micalg`.
- **Old algorithms**: partners on SHA-1 or 3DES need them accepted per partner without
  weakening the default.
- **Maintenance**: AS2 is security-sensitive and partner-facing; owning it means owning its
  interop bugs. OpenAS2 has years of field use. This weighs on the founder's decision as
  much as the test result.
