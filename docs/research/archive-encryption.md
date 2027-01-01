# Encryption of the archive at rest

A proposal for the founder (2027-01-02). Nothing of it is built. Today Libredi does not encrypt the
files of its archive, and [backup and restore](../backup.md#the-archive-and-the-database-at-rest)
says why: encrypt the volume. This page looks at when that is no longer enough, and what it would
take.

## In short

| Situation | Proposal |
| --- | --- |
| v1.0: one company, one machine | Keep the files in clear on an encrypted volume. Add a check before going live: is the volume encrypted? |
| The archive in a bucket | The bucket's own encryption, with a key of the customer's (SSE-KMS) when they ask for an audit of its use |
| A hosted offer, several customers on shared storage | Encrypt each file in the application, with a key per environment, before the second customer |

The decision asked for: agree that application-level encryption is not part of v1.0, and that it is
a condition of a shared hosted offer.

## What each choice protects against

| Someone gets | Encrypted volume | Encryption by the application |
| --- | --- | --- |
| A disk, a snapshot, a machine that was not wiped | Yes | Yes |
| A copy of the folder (a wrong `rsync`, a mounted share, a support bundle) | No | Yes |
| The bucket, by a wrong policy or a leaked key of it | No: the store decrypts for whoever may read | Yes |
| The host as root, while it runs | No | No: the keys are in the memory of the services |
| One service taken over | No | Partly: it opens what its keys open |
| A customer's data after they leave | Wait for every copy to go | Destroy their key, backups included |

The encrypted volume answers the threat that one machine really has. The application's answers those
of shared or remote storage, and the last line, which a hosted offer will be asked for.

## What it would change

The archive is addressed by the SHA-256 of the files. That has to stay: the database, the queues,
the audit log and the checks are built on it.

- **The address stays the hash of the clear text**, so that references, duplicate detection and
  replay do not change. It tells whoever sees the names whether a file they already have is there.
  With a key per environment, `HMAC-SHA-256(environment key, hash)` as the name in the store hides
  that; the database keeps the hash.
- **Each file is sealed on its own**: a random data key, AES-256-GCM by segments of 64 KiB (the
  STREAM construction, as age and Tink do), so that a file is read as a stream and a cut is found at
  the segment. The data key is wrapped by the key of the environment, in the header of the file.
- **Two hashes**: the address checks the clear text once opened; the SHA-256 of the sealed file,
  kept in `api.archive_objects`, lets backups and `scripts/check-archive.sh --read` check files
  without the keys.
- **Duplicates across environments are stored twice.** Files are small and rarely the same: no cost
  to speak of.
- **Keys**: the api, the worker, the translator and the connectors all read files. Sealing to a
  public key, as the endpoints' secrets do ([contracts/secrets](../../contracts/secrets/README.md)),
  lets a service that only writes hold no opening key; today that is none of the four. A key file
  mounted in each container is the least; a KMS that unwraps data keys, and logs it, is better where
  there is one.
- **Rotation**: a new environment key wraps new files; the old ones are wrapped again by a slow
  task, which rewrites headers only if the header is kept beside the file, or the whole file if it
  is inside.
- **Loss of the key is loss of the archive.** It must be kept apart from the machine and from the
  backups, and its restore drilled, like the backups' private key today.

## Cost

The processors of servers have instructions for AES-GCM, which make it cheap beside a flush to disk.
The cost is elsewhere: two implementations (TypeScript, Go) and their vectors, a migration that
rewrites every file while both forms are read, the keys in the installation, its checks and its
disaster recovery; and, for good, a key to have at hand in every restore.

## Options

1. **Nothing more** (today): documented, and nobody checks that it is done.
2. **Check it** (proposed for v1.0): `check-go-live.sh` looks for LUKS or dm-crypt under the volume
   of the archive and of the database (`lsblk`), and asks the operator to confirm otherwise, since
   an encrypted cloud volume looks like any other from inside.
3. **Encrypt in the application, one key per installation**: protects a copied folder and a bucket,
   for the whole cost above. Not proposed: the customers who need it need per-environment keys.
4. **Encrypt in the application, one key per environment** (proposed with the hosted offer): adds
   the separation of customers and deletion by destroying a key. The format should be age's or
   Tink's, not one of our own ([ADR 3](../adr/0003-reuse-before-build.md)).

What would bring option 4 forward: a customer whose contract asks for it, an archive in a bucket
that others administer, or a second customer on one installation.
