# Sealed secrets

How Libredi stores a secret (an endpoint password, a private key, a webhook secret) in the
database: sealed, never in clear. The TypeScript implementation is
[`packages/secrets`](../../packages/secrets/README.md); a service in another language (the Go
`connectors`, which open endpoint credentials) implements the same format and checks itself
against [`vectors.json`](vectors.json).

## Master keys

`LIBREDI_MASTER_KEYS` holds the master keys, as `id:base64key` pairs separated by commas. The
first is the **current** key, which seals; all of them open.

- An id is 1 to 32 characters: lower case letters, digits and `-`, starting with a letter or a
  digit (a date is a good id: `2026-12`).
- A key is 32 random bytes in standard base64, such as the output of `openssl rand -base64 32`.
- Refuse a key that is not 32 bytes, a key whose bytes are all the same, an id given twice and
  the same key under two ids.

The master keys never enter the database, a log or an error message.

## The sealed value

```text
lsec1.<key id>.<wrapped data key>.<sealed data>
```

All binary parts are base64url without padding (RFC 4648 §5).

| Part | Bytes |
| --- | --- |
| `<key id>` | The id of the master key that wraps the data key |
| `<wrapped data key>` | `nonce (12) ‖ AES-256-GCM(master key, data key (32)) ‖ tag (16)`: 60 bytes |
| `<sealed data>` | `nonce (12) ‖ AES-256-GCM(data key, secret) ‖ tag (16)`: 28 bytes plus the secret |

Each secret has its own random data key and each encryption its own random nonce. Both
encryptions authenticate associated data, UTF-8, with `\n` (0x0A) between the fields:

| Layer | Associated data |
| --- | --- |
| Wrapped data key | `lsec1` `\n` `wrap` `\n` key id `\n` context |
| Sealed data | `lsec1` `\n` `data` `\n` key id `\n` context |

The **context** names where the value is stored, such as
`endpoint:<endpoint id>:password` or `alerts:<environment>:webhook-secret`: 1 to 512 characters,
the same when sealing and opening. A value copied to another row or another field does not open
there, and neither does a value whose key id was changed.

## Opening

1. Split on `.`: exactly four parts, the first `lsec1`, the key id valid, the other two base64url.
   The wrapped data key is 60 bytes. Otherwise the value is malformed.
2. Find the master key by its id; if it is not in the keyring, say which id is missing.
3. Open the wrapped data key (nonce, ciphertext, tag), then the sealed data with it. A failure of
   either tag means the value was changed or belongs to another context: say so, without
   distinguishing which, and never show the value.

## Rotation

Put the new key first in `LIBREDI_MASTER_KEYS` and keep the old ones after it. Values sealed
before still open; `rewrap` seals each one again under the current key (a new data key and new
nonces). Once no stored value names an old key id, remove that key.

## Where Libredi stores them

The secrets of the endpoints (#397) are in `api.endpoint_secrets`
([migration 0015](../../packages/db/migrations/0015_endpoint_secrets.sql)), one row per endpoint and
field, with the context `endpoint:<endpoint id>:<field>`, such as `endpoint:12:password`. A field
is 1 to 32 characters: a lower case letter, then letters, digits and `-`.

| Who | Does | Through |
| --- | --- | --- |
| api | Seals what an admin enters; knows which fields are set, the key id and the date | `api.put_endpoint_secret`; `SELECT` of every column but `sealed` |
| connectors | Open a value when they start; rewrap the old ones after a rotation | `connectors.endpoint_secret`, `connectors.endpoint_secrets_to_rewrap`, `connectors.rewrap_endpoint_secret` |

The endpoint's settings name a stored secret as `{"stored": "<field>"}`, a field of the same
endpoint: a setting cannot point at another endpoint's secret.

## Test vectors

[`vectors.json`](vectors.json) gives two fictitious master keys (never use them) and values sealed
with them, the last one under the older key. An implementation must open each to its `secret`,
and must refuse each of them with a byte changed or with another context.
