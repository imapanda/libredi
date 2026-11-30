# @libredi/archive

The content-addressed archive of [ADR 5](../../docs/adr/0005-postgresql-as-the-only-stateful-backbone.md):
every raw and rendered file is stored once, under the SHA-256 of its bytes, and never changed. The
database refers to files by that address (`archive_objects` in the data model); jobs carry the
address, never the bytes (ADR 10, claim check).

```ts
import { FilesystemArchive, S3Archive } from "@libredi/archive";

const archive = new FilesystemArchive("/var/lib/libredi/archive");
// or: new S3Archive({ endpoint, bucket, region, accessKeyId, secretAccessKey, prefix: "production/" })

const { sha256, size, created } = await archive.put(bytes); // created: false when it was there
const same = await archive.get(sha256); // checked: never bytes that no longer match the address
await archive.has(sha256);
```

| Guarantee | Filesystem | S3 |
| --- | --- | --- |
| Written once | Written to `.incoming`, flushed, then `link`ed to its address, which fails if it exists | `If-None-Match: *`: AWS refuses to replace an object (412). A server that ignores it, as S3Mock does, rewrites the same bytes, which changes nothing |
| Never half written | A reader sees the address only once the file is whole | An object appears whole |
| Same bytes at once, from several replicas | One file; the others find it | One object; the others find it |
| Checked on read | SHA-256 of what is read, `CORRUPT` if it differs | The same, and the SHA-256 is sent on write (`x-amz-checksum-sha256`) so that the server refuses damaged bytes |
| Layout | `<root>/ab/cd/abcd...`, files read-only | `<prefix><sha256>` |

Errors are `ArchiveError`s with a `code`: `INVALID_ADDRESS` (an address is 64 lower-case hexadecimal
digits, so it is safe in a path or a key), `NOT_FOUND`, `CORRUPT`, `STORAGE_FAILED` (the disk, the
network, the server).

- **The filesystem driver** needs one filesystem for the archive and its `.incoming` folder (a
  Docker volume). Files are flushed and their folder too, so that a stored file survives a crash.
- **The S3 driver** signs its requests (Signature Version 4, with
  [aws4fetch](https://github.com/mhart/aws4fetch), MIT, no dependency) and sends them with
  `fetch`; it works with AWS and with servers that speak the S3 API. Protect the bucket where the
  server can: S3 Object Lock against overwrite and deletion, a lifecycle rule for retention (#95).
- **Retention** (#95) and a driver for other stores are not here.

## Tests

`archiveContract` (`src/contract.ts`) is one suite that every driver passes: store and read back,
write once, the same bytes from 8 writers at once (one of them creates the file where the storage
refuses a second write: the filesystem, AWS; set `LIBREDI_TEST_S3_EXCLUSIVE=true` against such a
server), an empty file and a 6 MB one, a file that is not
there, addresses that are not addresses (`../etc/passwd`), bytes damaged behind the driver's back,
and a fast-check property that any bytes come back as stored. `pnpm --filter @libredi/archive test`
runs it on the filesystem; `scripts/test-archive.sh` also runs it on S3, against
[S3Mock](https://github.com/adobe/S3Mock) in a container removed afterwards, as the CI does when the
package changes.
