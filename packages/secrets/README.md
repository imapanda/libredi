# @libredi/secrets

Secrets at rest: endpoint passwords and private keys, webhook secrets, tokens. Nothing of the kind
is stored in clear: it is **sealed** before it reaches the database and opened only by the service
that uses it ([#147](https://github.com/imapanda/libredi/issues/147)). The format, for every
language, is [`contracts/secrets`](../../contracts/secrets/README.md).

```ts
import { keyringFrom, open, seal } from "@libredi/secrets";

const keyring = keyringFrom(process.env.LIBREDI_MASTER_KEYS); // "2026-12:<base64>,2026-06:<base64>"
const context = `endpoint:${endpoint.id}:password`;
const sealed = seal(keyring, context, password); // "lsec1.2026-12.…": this goes in the column
const secret = open(keyring, context, sealed); // a Secret
client.login(user, secret.reveal()); // String(secret), JSON and logs show "[secret]"
```

| Function | Does |
| --- | --- |
| `keyringFrom(value)` | Reads `LIBREDI_MASTER_KEYS`; refuses malformed lists, keys that are not 32 bytes or not random, ids given twice, the same key under two ids |
| `seal(keyring, context, secret)` | A new data key encrypts the secret, the current master key encrypts the data key; both bound to the context and the key id |
| `open` / `openBytes` | The secret, as a `Secret` or as bytes |
| `needsRewrap`, `rewrap` | Rotation: whether a value is under an old master key, and the value sealed again under the current one |

Every failure is a `SecretError`: `MALFORMED` (not a sealed value), `UNKNOWN_KEY` (sealed under a
master key that is not in the keyring, named), `TAMPERED` (changed, or sealed for another
context), `BAD_KEYRING`. No message contains a secret or a key.

## Why this way

- **Envelope encryption**: the master keys stay in the environment (or a secret manager that
  fills it), never in the database or a backup of it. A database dump alone opens nothing.
- **Bound to its place**: the context (table, row, field) is authenticated, so someone who can
  write to the database cannot move a sealed password from one endpoint to another to have it sent
  to a server they control.
- **AES-256-GCM from `node:crypto`** (OpenSSL): no dependency, and the same primitive is in Go's
  standard library for the connectors.
- **`Secret`** hides itself from `console.log`, `JSON.stringify` and template strings; the value
  comes out only through `reveal()`, where it is used.

## Where it is used

The api seals what an admin stores for an endpoint (`services/api/src/configuration/secrets.ts`)
into `api.endpoint_secrets`, which its database role cannot read back; the Go connectors open the
values, and rewrap them after a rotation (`connectors rewrap-secrets`), with the same format
([`contracts/secrets`](../../contracts/secrets/README.md), #397).

## Tests

Properties: any secret and context come back; the sealed value never contains the secret, and the
same secret seals differently each time; any changed character is refused; another context is
refused; rotation; the keyring's refusals; `Secret` in strings, JSON and `inspect`; and the test
vectors of the contract, which the Go connectors will check too.
