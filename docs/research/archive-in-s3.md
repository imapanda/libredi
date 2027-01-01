# The archive in S3: what is missing, and how to move to it

A design for the founder (2027-01-02), with the procedure to move an installation without stopping
its intake. The driver exists and is tested on a real S3-compatible server
([`packages/archive`](../../packages/archive/README.md#the-s3-backend)). No service can be
configured with it yet: this page says what that takes, and proposes not to do it for v1.0.

## Why one would

One machine with a volume is what v1.0 installs, and it is enough: at 100,000 orders a day the
archive grows by about 46 GiB a month, and XFS has no limit on the number of files
([performance](../performance.md#a-day-of-production-on-one-machine-2026-12-11)). A bucket is worth
its moving parts when

- the services run on several machines, which then need a store that all of them reach;
- the archive has to outlive the machine without waiting for the backup of the night (versions and
  replication of the bucket);
- the volume cannot grow.

## What is missing

1. **The connectors, in Go.** They read and write the folder only. They need `PUT` with
   `If-None-Match`, `GET` with a range and `HEAD`, with the same rules as the TypeScript driver,
   checked against the vectors of [`contracts/archive`](../../contracts/archive/README.md). The
   choice to make is the library: `minio-go` (Apache-2.0) or the AWS SDK for Go (Apache-2.0).
2. **The configuration**, the same for the four services: an ordered list of stores (below), the
   endpoint, region, bucket and prefix, and credentials as files of `secrets/`, never in `.env`.
3. **The network.** The worker and the translator have no way out of the internal networks, on
   purpose, nor should the api (#612). A bucket outside needs one, limited to its address: a proxy
   that only reaches the store, as the connectors' egress rules do for partners. This is the part
   that changes the [threat model](../threat-model.md), and the reason for asking first.
4. **Backups.** `backup.sh` copies the folder. With a bucket, it copies nothing of the archive, and
   says so; the bucket's versions and replication take over, and `verify-backup.sh` checks the
   references against a listing.
5. **`scripts/check-archive.sh`** already compares any archive that lists its objects: it needs the
   configuration only.

## Several stores, in order

The setting that makes a move possible without a stop is a list rather than a choice:

- **writes go to the first store**;
- **reads ask each store in turn**, and only an object that none has is missing. A store that does
  not answer is an error, never "missing";
- **removals (retention) go to every store.**

An object is the same bytes under the same address in both, so the order in which they are asked
changes nothing but time. Nothing else has to know that a move is going on.

## The move

Each step can be stopped and taken again; none stops the intake; until the last one, going back is
changing the list.

| Step | Stores | What it does |
| --- | --- | --- |
| 1. Everyone reads both | `folder, bucket` | Restart the services one by one. Writes still go to the folder; a service restarted later cannot miss what another wrote, since nobody writes to the bucket yet |
| 2. Everyone writes to the bucket | `bucket, folder` | Restart them one by one. During the restarts some write to one and some to the other: each already reads both |
| 3. Copy | | Go through the folder by address and store each object in the bucket, unless it has it. Its bytes are checked when read and by the store when written; what is interrupted goes on after the last address, and a second run costs a question per object |
| 4. Check | | `check-archive.sh --read` on the bucket alone: every file that the database refers to is there and intact |
| 5. The folder retires | `bucket` | Restart them one by one. Keep the folder until a backup cycle has passed, then remove it |

Step 2 comes before the copy, not after: from then on the folder no longer grows, so that one pass
is enough and its end is known.

What the tests have to show, on a real server: writers that go on during the five steps, with a
service of each step running at the same time; a copy killed at any point and taken again; a store
that fails in the middle of each step; an object damaged in the folder, which the copy reports and
does not carry over.

## Proposal

Not in v1.0. Then, in this order: the connectors' driver, the list of stores in the four services,
the way out of the network with its entry in the threat model, the command that copies. What asks
for a decision now is only the third point: whether the services that hold the business data may
reach a store outside the machine, and through what.
