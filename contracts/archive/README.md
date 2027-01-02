# The archive on disk and in a bucket

How the files received and sent are stored, so that every service writes and reads the same ones.
The TypeScript implementation is [`packages/archive`](../../packages/archive/README.md) (the api,
the worker and the translator); the Go connectors implement the folder in
`services/connectors/internal/archive`. Both check themselves against
[`vectors.json`](vectors.json).

## Address

An object is addressed by the SHA-256 of its bytes, as 64 lower case hexadecimal characters. Any
other text is refused before a path is made of it. An object never changes: the same address is
always the same bytes.

## Layout

| Path | Holds |
| --- | --- |
| `objects/<first 2 characters>/<next 2>/<the 64 characters>` | One object, whole: a file of mode `0440`, or an object of the bucket under the prefix of the archive |
| `tmp/<32 random hexadecimal characters>.part` | A write in progress; in a bucket, of a large object only, and its lifecycle rules expire what is left there. In a folder, one that is over an hour old belongs to a process that stopped: the worker removes them, every hour |
| `databases/<id>` | One for each database that uses the archive, by its id (a UUID, `worker.archive_watch`), left by its first sweep of retention. While there are two, no worker removes a file: neither knows what the other needs |

Nothing else is written there. An object is a regular file: a file of `objects/` whose name is not
the SHA-256 of its bytes, or anything that is not a regular file at the address of an object, is
damaged.

## Writing to a folder

The order is the contract: whatever step a process, the system or the power stops at, an address
either has its whole object or has none, and an object whose write was acknowledged is still there.

The folder of the archive itself is made when Libredi is installed. Each service makes `objects` and
`tmp` in it once, when it starts or first needs them, and never again: once the volume is gone,
nothing is stored in its mount point, where the volume would hide it when it comes back. Then, for
each object:

1. Write the bytes to a new file of `tmp/`, hashing them on the way.
2. Flush the file to disk (`fsync`).
3. Read it back. When it does not hash to its address, the bytes changed in memory while they were
   written, or the file system did not take them all though it said so: remove it and fail.
4. Create the two folders of the object if they are missing, and flush the folders that hold their
   names (`objects/<2>`, `objects` and the root). A folder that is already there may come from a
   process that stopped before it flushed it, so each process flushes each one once.
5. Link the file to its address (`link`, never a rename, which would replace an object). When the
   address is taken, read the stored object: if it is damaged, the new file replaces it (`rename`).
6. Date the object from now when it was already there and whole (`utimes`): retention removes the
   files that nothing refers to a month after they were last stored. Nothing else goes by this date,
   which a file system without dates, or a file of another user, does not take.
7. Flush the folder of the object, also when the object was already there: the process that wrote it
   may have stopped before doing so.
8. Remove the name in `tmp/`, and answer.

A file system that cannot flush a folder (`EINVAL`, `ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`) is taken as
it is. Every other error, of a flush as of a write, fails the write: the caller must not acknowledge
the file.

Removing an object (retention only) flushes its folder too, so that it does not come back.

## Writing to a bucket

One `PutObject` with `If-None-Match: *`, so that an object is never replaced, and with the SHA-256
of the body (`x-amz-checksum-sha256`), so that the store refuses a body cut or changed on the way.
The store shows an object whole or not at all.

## Reading

A file is opened as what it must be: without following a link or waiting for a pipe (`O_NOFOLLOW`,
`O_NONBLOCK`), then checked to be a regular file (`fstat`), and read up to the size it has then,
which an object keeps. Anything else is damaged, and gives no byte; asked for its size, it is
damaged too. The folders above it may be links: to a volume mounted elsewhere, for instance.

The bytes are hashed as they are read. The last ones are given out only once the whole matches the
address, so a reader that copies an object elsewhere never completes a damaged one.

| What happened | TypeScript (`ArchiveError.code`) | Go (`errors.Is`) | Try again |
| --- | --- | --- | --- |
| Not 64 lower case hexadecimal characters | `INVALID_ADDRESS` | `ErrInvalidRef` | No |
| No object at this address | `NOT_FOUND` | `ErrNotFound` | No |
| The stored bytes do not hash to their address | `CORRUPTED` | `ErrCorrupted` | No: restore the object |
| The disk, the volume or the store failed, or the answer was cut before its end | `UNAVAILABLE` | `ErrUnavailable` | Yes |
| The bytes to store do not hash to the address announced | `HASH_MISMATCH` | | No |
| The file to store is over the limit | `TOO_LARGE` | `ErrTooLarge` | No |

An archive without its `objects` folder is a volume that is not there: `UNAVAILABLE`, never
`NOT_FOUND`.

## Test vectors

[`vectors.json`](vectors.json) holds fictitious contents. An implementation must

- store each of `objects` and leave exactly its `path`, with its bytes and its mode, and nothing in
  `tmp/`; and read back, from files laid out by hand, each one whole;
- refuse each of `damaged`: `stored` is what the disk holds at the address of the object `of`. Every
  reader reports the damage and never gives out the last byte, and a new write of the right bytes
  repairs it;
- refuse each of `invalidAddresses` without touching a file.

A content is given as text (`utf8`), as `base64`, or as `repeat`, a base64 pattern repeated and cut
to `size` bytes.
