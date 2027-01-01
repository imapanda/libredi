# @libredi/secrets

Secrets at rest: endpoint passwords and private keys, webhook secrets, tokens. Nothing of the kind
is stored in clear: it is **sealed** before it reaches the database and opened only by the service
that uses it ([#147](https://github.com/imapanda/libredi/issues/147)). The format, for every
language, is [`contracts/secrets`](../../contracts/secrets/README.md).

```ts
import { keyringFrom, open, seal, sealKeyFrom } from "@libredi/secrets";

// The api: the public key only, "2026-12:<base64>". It seals and cannot open.
const sealKey = sealKeyFrom(process.env.LIBREDI_SEAL_PUBLIC_KEY);
const context = `endpoint:${environment}:${endpoint.id}:password`;
const sealed = seal(sealKey, context, password); // "lsec2.2026-12.…": this goes in the column

// Whoever holds the private keys (the Go connectors; here, tests) opens it.
const secret = open(keyringFrom(privateKeys), context, sealed); // a Secret
client.login(user, secret.reveal()); // String(secret), JSON and logs show "[secret]"
```

| Function | Does |
| --- | --- |
| `sealKeyFrom(value)` | Reads `LIBREDI_SEAL_PUBLIC_KEY`, one `id:base64key`; refuses a key that is not 32 bytes or is all one byte |
| `seal(sealKey, context, secret)` | A new ephemeral X25519 key, a key derived from the shared secret (HKDF-SHA256), AES-256-GCM bound to the context and the key id |
| `keyringFrom(value)` | Reads private keys as `LIBREDI_SEAL_PRIVATE_KEYS` holds them: for tests and the vectors, never in the api |
| `open` / `openBytes` | The secret, as a `Secret` or as bytes, with the private keys |
| `sealKeyOf(keyring)`, `keyIdOf(sealed)` | The public key of the current private key; the key a value is sealed to |

Every failure is a `SecretError`: `MALFORMED` (not a sealed value), `UNKNOWN_KEY` (sealed to a
key that is not in the keyring, named), `TAMPERED` (changed, or sealed for another context),
`BAD_KEYRING`. No message contains a secret or a key.

## Why this way

- **Sealed to a public key**: the api, which receives the secrets, holds only the public key. A
  flaw of the api, a dump or a backup does not open a stored value; only the connectors, which
  connect with them, hold the private keys, in their environment.
- **Bound to its place**: the context (environment, endpoint, field) is authenticated, so someone
  who can write to the database cannot move a sealed password from one endpoint, field or
  environment to another to have it sent to a server they control.
- **X25519, HKDF-SHA256 and AES-256-GCM from `node:crypto`** (OpenSSL): no dependency, and the
  same primitives are in Go's standard library for the connectors.
- **`Secret`** hides itself from `console.log`, `JSON.stringify` and template strings; the value
  comes out only through `reveal()`, where it is used.

## Where it is used

The api seals what an admin stores for an endpoint (`services/api/src/configuration/secrets.ts`)
into `api.endpoint_secrets`, which its database role cannot read back; the Go connectors open the
values, and rewrap them after a rotation (`connectors rewrap-secrets`), with the same format
([`contracts/secrets`](../../contracts/secrets/README.md), #397).

## Tests

Properties: any secret and context come back with the private key, never with the public one;
the sealed value never contains the secret, and the same secret seals differently each time; any
changed character is refused; another endpoint, field or environment is refused; low-order keys;
the keys' refusals; `Secret` in strings, JSON and `inspect`; and the test vectors of the contract,
sealed by this package and by the Go connectors, which check them too.
