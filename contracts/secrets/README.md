# Sealed secrets

How Libredi stores a secret (an endpoint password, a private key, a webhook secret) in the
database: sealed, never in clear, and sealed to a **public key**, so that the service that seals
it cannot open it. The TypeScript implementation is
[`packages/secrets`](../../packages/secrets/README.md), which the api seals with; the Go
`connectors`, which open the endpoints' credentials, implement the same format in
`services/connectors/internal/secret`. Both check themselves against [`vectors.json`](vectors.json).

## Sealing keys

A sealing key is an X25519 key pair (RFC 7748) with an id.

- `LIBREDI_SEAL_PRIVATE_KEYS` holds the private keys, for the service that opens (the
  connectors only), as `id:base64key` pairs separated by commas. The first is the **current**
  key, whose public key values are sealed to; all of them open.
- `LIBREDI_SEAL_PUBLIC_KEY` holds the public key of the current key, `id:base64key`, for the
  service that seals (the api). It is not a secret. `connectors seal-public-key` prints it.
- An id is 1 to 32 characters: lower case letters, digits and `-`, starting with a letter or a
  digit (a date is a good id: `2026-12`).
- A key is 32 bytes in standard base64. A private key is 32 random bytes. Refuse a key that is
  not 32 bytes, a key whose bytes are all the same, an id given twice and the same private key
  under two ids.

The private keys never enter the database, a log or an error message.

## The sealed value

```text
lsec2.<key id>.<ephemeral public key>.<sealed data>
```

All binary parts are base64url without padding (RFC 4648 §5).

| Part | Bytes |
| --- | --- |
| `<key id>` | The id of the sealing key the value is sealed to |
| `<ephemeral public key>` | A new X25519 public key for each value: 32 bytes |
| `<sealed data>` | `nonce (12) ‖ AES-256-GCM(data key, secret) ‖ tag (16)`: 28 bytes plus the secret |

Sealing a secret to the public key `R` of the sealing key `id`:

1. Make an ephemeral X25519 key pair `(e, E)` and compute `shared = X25519(e, R)`. Refuse an
   all-zero `shared` (a public key of low order).
2. `data key = HKDF-SHA256(ikm = shared, salt = E ‖ R, info = "lsec2" \n "key" \n id, 32 bytes)`.
3. Encrypt the secret with AES-256-GCM under the data key, with a random 12-byte nonce and the
   associated data `"lsec2" \n "data" \n id \n context` (UTF-8, `\n` is 0x0A).

The **context** names where the value is stored, such as
`endpoint:<environment>:<endpoint id>:password`: 1 to 512 characters, the same when sealing and
opening. A value copied to another row, field or environment does not open there, and neither
does a value whose key id was changed.

## Opening

1. Split on `.`: exactly four parts, the first `lsec2`, the key id valid, the other two base64url
   in their canonical form. The ephemeral key is 32 bytes and the sealed data at least 28.
   Otherwise the value is malformed.
2. Find the private key by its id; if it is not in the list, say which id is missing.
3. Compute `shared = X25519(private key, E)`; an all-zero result refuses the value. Derive the data
   key as above, with `R` the public key of that private key, and open the sealed data. A failure
   means the value was changed or belongs to another context: say so, without saying which, and
   never show the value.

## Rotation

Make a new key pair; put its private key first in `LIBREDI_SEAL_PRIVATE_KEYS`, keep the old ones
after it, and give its public key to the sealer. Values sealed before still open; a rewrap opens
each one with its old key and seals it again to the current one (a new ephemeral key and nonce).
Once no stored value names an old key id, remove that key.

## Where Libredi stores them

The secrets of the endpoints (#397) are in `api.endpoint_secrets`
([its migration](../../packages/db/migrations/0018_endpoint_secrets.sql), and
[the one that seals to a public key](../../packages/db/migrations/0022_sealed_to_public_keys.sql)),
one row per endpoint and field, with the context `endpoint:<environment>:<endpoint id>:<field>`,
such as `endpoint:test:12:password`; the environment is the key of the endpoint's environment.
A field is 1 to 32 characters: a lower case letter, then letters, digits and `-`.

The private keys of the AS2 gateway (#169) are in `api.as2_certificates`, one for each certificate
of ours, with the context `as2-certificate:<environment>:<fingerprint>:privateKey`; the fingerprint
is the SHA-256 of the certificate, in hexadecimal. A key moved to another certificate does not
open. The same three do the same things with them.

| Who | Does | Through |
| --- | --- | --- |
| api | Seals what an admin enters, to the public key; knows which fields are set, the key id and the date | `api.put_endpoint_secret`; `SELECT` of every column but `sealed` |
| connectors | Open a value when they start; rewrap the old ones after a rotation | `connectors.endpoint_secret` and `connectors.endpoint_secrets_to_rewrap` (each with the endpoint's environment), `connectors.rewrap_endpoint_secret` |

The endpoint's settings name a stored secret as `{"stored": "<field>"}`, a field of the same
endpoint: a setting cannot point at another endpoint's secret.

Values sealed before migration 0022 (`lsec1.`, under symmetric master keys that the api held too)
are kept but no longer open: store them again.

## Test vectors

[`vectors.json`](vectors.json) gives two fictitious private keys (never use them), the public key
of the current one, and values sealed to them by each implementation (`sealedBy`), one to the
older key. An implementation must open each to its `secret`, and must refuse each of them with a
byte changed or with another context.
