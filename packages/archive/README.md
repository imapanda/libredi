# @libredi/archive

The content-addressed archive of Libredi: raw files as received and files as rendered, each stored
once under the SHA-256 of its bytes and never changed
([architecture](../../docs/architecture.md#reliability-model), [ADR
5](../../docs/adr/0005-postgresql-as-the-only-stateful-backbone.md)). Requests and jobs carry these
addresses instead of the files ([ADR
10](../../docs/adr/0010-service-boundaries-and-communication.md)).

The package is a library: it knows nothing of messages, tenants, the database or retention. The
`api` and the `worker` record which message refers to which address.

## Use

```ts
import { ArchiveError, FilesystemArchive } from "@libredi/archive";

const archive = await FilesystemArchive.open("/var/lib/libredi/archive");
const { sha256, size, created } = await archive.put(bytes); // or a stream of chunks
const again = await archive.get(sha256); // checked against its address
for await (const chunk of archive.read(sha256)) {
  // a large file, chunk by chunk; checked at the end
}
```

| Method | Does |
| --- | --- |
| `put(content, { expectedSha256? })` | Stores bytes (a `Uint8Array`, or any async iterable of them, such as a Node.js stream) and returns `{ sha256, size, created }`. `created` is false when the same bytes were already there. With `expectedSha256`, bytes that hash to something else are refused (`HASH_MISMATCH`) and nothing is stored |
| `get(sha256)` | The bytes, after checking that they still hash to their address |
| `read(sha256)` | The bytes as a stream of chunks of 1 MiB at most, for a large file (the filesystem archive reads a small file in one chunk of its size). The check is made before the last chunk: a damaged object throws instead of finishing, so act on what you read only once the stream ends |
| `stat(sha256)`, `has(sha256)` | The size of an object, or whether it exists, without reading it |
| `list({ after?, stray? })` | Every object by address, with its size and when it was stored, a folder or a page at a time in memory. `after` goes on from an address; `stray` is told of each file there that is not an object. For what goes through the whole archive, never for a job |

Every failure is an `ArchiveError` with a `code`:

| Code | Meaning |
| --- | --- |
| `INVALID_ADDRESS` | The address is not 64 lowercase hexadecimal characters. Checked before any file is touched, so an address can never name a path such as `../..` |
| `NOT_FOUND` | No object has this address |
| `CORRUPTED` | The stored bytes no longer hash to their address: a disk fault, or a change made behind the archive's back. The message names the address and the hash found; restore the object from a backup or from its source |
| `HASH_MISMATCH` | `put` was given bytes that do not hash to `expectedSha256` |
| `TOO_LARGE` | The content given to `put` is over the largest object the store takes (5 GiB in S3) |
| `UNAVAILABLE` | The store could not be read or written: a full disk, a volume that is not there, no permission, a connection cut before the end. It says nothing against the object: the same call may work later. `cause` is the system's own error |

An error thrown by the stream given to `put` is the caller's own and comes back as it is.

## The filesystem backend

`FilesystemArchive.open(root)` keeps each object in its own file,
`objects/<first 2 hex>/<next 2 hex>/<64 hex>`, read-only (mode `0440`). The layout and the order
of a write are a [contract](../../contracts/archive/README.md): the connectors implement it in Go on
the same folder, and both are checked against the same test vectors.

- **Atomic and write-once.** A write goes to a temporary file in `tmp/`, hashed as it is written,
  flushed to disk and read back. It is then published with a hard link to its address. The link
  either creates the whole object or fails because the object exists, so a reader never sees half a
  file, two writers of the same bytes store them once, and an object is never replaced by other
  bytes.
- **Durable.** `put` returns once the object would survive a power cut: its bytes are flushed, and
  so is every name that leads to it (its folder, and the folders above it the first time the process
  uses them), also when the object was already there, since whoever wrote it may have stopped
  half-way. A flush that fails fails the write. Only a file system that cannot flush a folder at all
  (the contract lists the errors that say so) is taken as it is.
- **Checked when written.** The file is read back, as the system holds it, before it has an address:
  bytes that a caller changed while they were written, or that a file system (a network share) did
  not take though it said so, are never an object. What a disk loses later shows when the object is
  read.
- **Repair.** When `put` finds that the stored copy of the same bytes is damaged, it replaces it
  with the good copy it has just written (an atomic rename) and returns `created: false`.
- **Leftovers.** A process killed in the middle of a write leaves a `tmp/*.part` file. Call
  `removeLeftovers(olderThanMs)` at startup or on a schedule to remove those older than an hour by
  default; objects are never touched. It goes on past a file it cannot remove, and says so at the
  end.
- **Bytes that are already there.** Given all at once, as the services do, they are hashed before
  anything is written: when the object is there and whole, it is read and nothing is written. A
  retry of a job costs reads, not files and flushes.
- **Memory.** A content or a file goes through by chunks of 1 MiB at most, one at a time, whatever
  its size; `put` of a stream asks for the next chunk once the previous one is written.
- **Many objects.** The two levels of folders are 65,536 folders: about 150 files in each for 10
  million objects, 1,500 for 100 million, which any file system takes. The number of files (inodes)
  is what runs out first: see [the volume of the
  archive](../../docs/performance.md#a-day-of-production-on-one-machine-2026-12-11).
- **Requirements.** `root` must be on one filesystem that supports hard links and `fsync`: any
  local filesystem, or a shared volume that does (not every network share). Several processes and
  machines may share it.

## The S3 backend

`new S3Archive(client, { bucket, prefix? })` keeps each object under the key
`<prefix>objects/<2 hex>/<2 hex>/<64 hex>` of a bucket. `client` is the `S3` client of
`@aws-sdk/client-s3` version 3, passed as it is: the package does not depend on the AWS SDK and
calls only the methods of its `S3Client`. Any S3-compatible store works if it supports conditional
writes (`If-None-Match: *`) and SHA-256 checksums. No service can be configured with it yet: they
all use the folder.

```ts
import { S3 } from "@aws-sdk/client-s3";
import { S3Archive } from "@libredi/archive";

// The archive tries again by itself: one attempt per call of the client.
const client = new S3({ region: "eu-west-3", maxAttempts: 1 });
const archive = new S3Archive(client, { bucket: "libredi-archive", prefix: "production/" });
```

- **Write-once.** A write sends `If-None-Match: *`, so the store refuses to replace an existing
  key (412); two writers of the same bytes store them once. S3 makes an object visible whole or
  not at all, so a write is atomic.
- **Integrity on the way.** A write sends the SHA-256 of the body (`ChecksumSHA256`), and the store
  refuses a body cut or damaged in transit. Every read is checked against the address, as on the
  filesystem, and a damaged object is repaired by a new `put` of the right bytes.
- **Size and memory.** A content of one part at most (`partSize`, 8 MiB) goes up in one call. A
  larger one goes up in parts, one in memory at a time and one more to see whether it is the last,
  to a temporary key under `<prefix>tmp/`: its address is known at its end only. The store then
  copies it to its address, whole or not at all, and the temporary key goes. One object is at most 5
  GiB (`maxSize`), what a copy takes: `TOO_LARGE` past it. A process that stops half-way leaves a
  temporary key or an unfinished upload, never an object: give the bucket lifecycle rules that
  expire `<prefix>tmp/` after a day and abort incomplete uploads after a day.
- **A store that fails.** Each call has a time limit (`timeoutMs`, 20 s, and as much again for each
  5 MiB to take or to copy) and is tried four times (`attempts`) with random waits that double from
  200 ms (`backoffMs`) up to 5 s, when its failure may pass: no answer, 408, 409, 429, 5xx, a body
  that arrived damaged. A download that is cut, or that gives no byte for `timeoutMs`, goes on from
  where it stopped.
- **Errors.** A missing key (404) is `NOT_FOUND`. Any other error of the store (no permission, a
  bucket that does not exist, a network failure) is `UNAVAILABLE`, and so is an answer that stops
  before the size the store announced: only bytes received whole can be `CORRUPTED`.
- **Rights.** `s3:GetObject`, `s3:PutObject`, `s3:ListBucket`, and `s3:DeleteObject` for retention.
  Without `ListBucket`, S3 answers 403 for a key that does not exist, which reads as `UNAVAILABLE`.
  On a bucket with versions, a removal leaves the earlier version: expire the noncurrent ones, or
  what retention removes stays. A `HEAD` cannot tell a bucket that does not exist from a key that
  does not: `has` and `stat` then say that there is no object; every other call fails.

It passes the same conformance suite as the other backends twice:

- with `FakeS3`, an in-process bucket that answers as AWS does for these calls (404, 412,
  `BadDigest`), in every test run;
- through the `S3` client of the AWS SDK v3, as production uses it, against a real S3-compatible
  server: `scripts/test-archive-s3.sh` starts [versitygw](https://github.com/versity/versitygw)
  (Apache-2.0, pinned by digest) in a container and runs `src/s3-server.test.ts`, which is
  skipped otherwise. CI runs it when this package or the script changes. versitygw was chosen
  because it honours `If-None-Match: *` (412, one winner among twelve concurrent writers) and
  `x-amz-checksum-sha256` as AWS does; S3Mock ignores the condition, and MinIO no longer
  publishes images. The test also cuts the network in the middle of uploads and
  downloads.

It has not run against an AWS account: no credentials in the tests.

## Retention

Files are kept until a [retention policy](../../contracts/retention/README.md) lets them go.
The database knows which message refers to which file: the worker's retention sweep
([#456](../../services/worker/README.md#retention-456)) decides in the database which messages are
past their retention, and removes with `applyRetention` the files that no message refers to any
more. `planRetention` is for a plan of records read elsewhere.

```ts
import { applyRetention, formatRetentionPlan, loadRetentionPolicy, planRetention } from "@libredi/archive";

const policy = loadRetentionPolicy(JSON.parse(text)); // defaults filled in, RetentionPolicyError otherwise
const plan = planRetention(policy, records, new Date()); // records: { sha256, environment, documentType, archivedAt, legalHold }
console.info(formatRetentionPlan(plan));
await applyRetention(plan, archive); // dry run: removes nothing
await applyRetention(plan, archive, { dryRun: false });
```

- `planRetention` touches nothing. A file is in `removals` when every record that refers to it is
  past its retention and none is on legal hold; records of an environment with no policy keep
  their files, with a warning, and so does a policy shorter than the defaults.
- `applyRetention` is a dry run unless `dryRun: false` is given. It removes eight files at a time.
  It goes on when one file cannot be removed and lists it in `failed`; a file already gone counts as
  `missing`, so a plan can be applied twice.
- Removing is the only change an archive allows after a write: the backends implement
  `RemovableArchive.remove`, and nothing but retention calls it.

## The check against the database

`checkArchive(archive, options)` reads the list of the objects and that of the files the database
refers to side by side, by address, and tells each thing that does not match: missing, damaged
(another size or, with `read: true`, other bytes), unreadable, or that nothing refers to. It holds a
page of each list, asks again about whatever does not match before it tells it, since both go on
changing, and changes nothing. `after` goes on from an address and `addressesOfPart(k, n)` cuts the
archive in equal parts. The api's `src/check-archive.ts` runs it on PostgreSQL, and
`scripts/check-archive.sh` on a stack ([operations](../../docs/operations.md#the-check-of-the-archive)).

## Other backends

`Archive` is the interface every backend implements; `MemoryArchive` keeps objects in memory for
the tests of other packages.

`@libredi/archive/testing` exports `FakeS3` and `archiveConformance(name, subject)`, the Vitest
suite that every backend must pass: random bytes cut into random chunks come back under their
SHA-256; twelve concurrent writers store one object; a write that fails at a random point leaves
nothing; a wrong `expectedSha256` stores nothing; a damaged object is detected by `get` and `read`
and repaired by a new `put`; a missing object or a bad address gives the right code. The
filesystem, memory and S3 backends all pass it.

`src/filesystem-crash.test.ts` stops the filesystem backend at every step of a write, and in the
middle of one, on a model of a disk that forgets what was not flushed (`src/crash-disk.ts`): a power
cut, a process killed and followed by another, a disk that fails or lies. The Go connectors have the
same model and the same test.
