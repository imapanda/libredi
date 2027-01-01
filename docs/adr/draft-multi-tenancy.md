# Draft: several customers on one installation

- Status: **draft for the founder**, no number, nothing decided
- Date: 2027-01-01
- Issue: #175 (epic #174, milestone M10)

> A proposal, with a prototype that runs in a test database and nowhere else. No hosted offer exists,
> and nothing here changes an installation: one customer, one installation stays the product.

## The question

A hosted offer would run many customers ("tenants") on shared machines. What keeps one customer's
partners, files and messages from another, and what does it cost? Today an installation has one
customer: nothing in the database, the queues, the archive or the services says whose a row is.

## Three ways

| | A. An installation each | B. A database each, services shared | C. One database, row-level security |
| --- | --- | --- | --- |
| What separates | The pods, the network, the database, the archive, the keys | The database and its logins | A policy on each table, and a setting of each transaction |
| A forgotten `WHERE` | Reaches nobody else | Reaches nobody else | Stopped by the policy |
| A service that is taken over | Reaches one customer | Reaches all | Reaches all |
| Connections to PostgreSQL | About 64 for each customer with two replicas (96 during an update), 32 with one | A pool for each customer in each replica | As today |
| Work to get there | None: the Helm chart (#176), a namespace each | The services choose the database: pools, queues, `LISTEN`, schedules for each | The list below |
| Restore, move or delete one customer | As today | As today | To be written: an export and an import |
| Upgrade | One at a time, and one can wait | One at a time | All at once |

**Recommendation: start with A, and keep C for when A costs too much.** A customer with its own
namespace, database and archive is isolated by what exists, is tested and is easy to explain in a
contract. It costs memory: the chart asks for about 2.1 GiB with its two replicas of everything, half
of that with one. At ten or thirty customers that is a few machines; at a few hundred it is the
reason to do C. This differs from the title of #175, which is why it is a question and not a plan.

The rest of this page is C: what it takes, measured and tried, so that the choice is made on facts.

## C, in detail

### The tenant is above the environment

A tenant has its own `test` and `production`. `environment_id` is already in 13 tables, and in the
composite foreign keys that keep a message in the environment of its partner, flow and endpoint
([0002](../../packages/db/migrations/0002_configuration.sql),
[0003](../../packages/db/migrations/0003_messages.sql)). So `api.environments` gets a `tenant_id`, and
**the environment is the key of isolation**: no second column beside it, which would need its own
foreign keys to agree with the first. Only what belongs to a customer and to no environment gets a
`tenant_id` itself: `mappings` and `tokens`.

### Whose turn it is

Each transaction says it: `set_config('libredi.tenant', …, true)`, forgotten when it ends, so that a
connection given back to the pool keeps nothing. Unset, every table is empty. Who sets it:

| Service | The tenant comes from |
| --- | --- |
| `api` | The token, found by a function that gives the tenant with the hash; never a header or a parameter |
| `worker` | The message of the job, asked of the database (`api.enter_tenant_of_message`), whatever the job says |
| `connectors` | The endpoint it works for, which must first come from the database: today it is a file (`connectors.json`), one for the deployment. The largest piece of work of the list |
| `mcp` | Nothing: it passes the caller's token on |

Most queries of the api run outside a transaction today. Each would become one, with a statement more:
a change of every repository of `services/api/src/storage`.

### The policies

One per table, for every command and the service roles:

| Tables | Rule |
| --- | --- |
| `partners`, `partner_identifiers`, `endpoints`, `flows`, `messages`, `interchanges`, `reference_counters`, `audit_log`, `alert_acknowledgements`, `alert_settings`, `alert_tests`, `specifications`, `retention_floors` | `environment_id` is one of the tenant's |
| `environments`, `mappings`, `tokens`, `tenants` | The tenant |
| `documents`, `transitions`, `outputs`, `message_files`, `output_files`, `deliveries`, `flow_mappings`, `mapping_versions`, `endpoint_secrets` | The row it hangs from is visible. To become `environment_id` too for the large ones: see the costs |
| `message_states`, `state_moves`, `enqueuing_moves` | None: the same for all |

`audit_log` has entries without an environment (a token created), which nobody would see: it needs a
`tenant_id`.

**The functions of the services change owner.** PostgreSQL applies no policy to the owner of a table,
and some fifty `SECURITY DEFINER` functions run as `libredi_owner`, which owns them all: with the
policies alone, each function would be a hole. They move to a role that owns no table
(`libredi_functions`). `FORCE ROW LEVEL SECURITY` would also close it, but the migrations act as the
owner: an `UPDATE` in a later migration would find no row and say nothing.

### What the queues need

- **A fair share.** One queue serves everyone, in order: a customer who sends 100,000 files makes the
  others wait. pgmq 1.13 reads round-robin by a group given in the headers of a job
  (`read_grouped_rr`), to be tried at volume with the tenant as the group; a limit of jobs at once for
  each tenant goes with it.
- The services that consume a queue see every job. A job holds ids and hashes, no content.
- `LISTEN` channels are the same for all: what they say is a table name, which is no secret.

### What the archive needs

- **Its own folder or prefix for each environment**, and `archive_objects` keyed by environment and
  hash. Today a file sent by two customers is stored once: the second one could learn that it exists,
  and the retention of one would depend on the other. The price is a file kept twice.
- **Keys**: the sealing keys of the secrets, and an encryption of the archive, for each tenant. A
  customer who leaves is then also deleted from the backups, by deleting a key.

### An installation that exists

It becomes the tenant `default`, in one migration: a column with a value on three tables, the policies
and the owners, without a rewrite of the large tables and without moving a file (its environments keep
the archive's root as their prefix). `libredi.tenant` has `default` as its value for the logins of an
installation with one tenant (`ALTER ROLE … SET`), so that the services need no change to go on. The
columns on `transitions` and `documents` are added empty, filled by batches, and used by the policies
in a later release.

## What it costs, measured

On the seeding tool of #678: 284,000 messages over a year, 1.1 million moves, spread over 50 tenants,
PostgreSQL 18. Pages read (8 KiB), which do not depend on the load of the machine.

| Query | Today, one customer | 50 tenants, policies, same SQL | The same, SQL changed |
| --- | --- | --- | --- |
| First page of the messages, largest tenant | 208 | **224,148** | 230 |
| First page of the messages, small tenant | | 13,670 | 245 |
| Failed messages, largest tenant | 365 | 26,728 | 1,486 |
| One message | 9 | 11 | 11 |
| Its history | 4 | 22 | 7 |
| What a partner sent today | 776 | 802 | 800 |
| Moves of one day | 161 | 1,877 | 131 |

- **The policy itself is cheap**: two pages for one message. What costs is that `environments.key` is
  no longer unique: the queries find the environment by a join on its key, and PostgreSQL then no
  longer walks the messages in order. "SQL changed" gives the id of the environment to the query, and
  adds an index on `(environment_id, id)`.
- **A policy through the parent costs more on many rows** ("moves of one day"): with an
  `environment_id` of its own, `transitions` grew from 260 to 269 MB and reads no more than today.
- Searching a partner's messages reads the whole environment in both cases (the filter compares the
  id as text): a defect of today that more tenants make worse.
- Not measured: the time of the extra statement in each transaction, and the workers under load.

## How it can leak, and the test that catches it

[`multi-tenancy.prototype.test.ts`](../../packages/db/src/multi-tenancy.prototype.test.ts) runs the
first nine on the prototype, on PostgreSQL, with two tenants that hold the same data.

| The leak | The test |
| --- | --- |
| A query without its `WHERE` | Each table shows a tenant its own rows, and nobody any without a turn |
| A table added without a policy | The catalogue: one policy on every table, or a reason in a list |
| A second policy that opens the first | The same: exactly one, for every command |
| A function that runs as the owner of the tables | The catalogue, and each function given the ids of the other tenant |
| A write into another tenant's environment | Refused (`42501`) |
| A foreign key that names another tenant's row: PostgreSQL checks it as the owner | The list of the keys without an environment, five today (`duplicate_of`, `replay_of`…), to be closed |
| A turn that outlives its transaction on a pooled connection | The next transaction sees nothing |
| A job that says whose it is | The worker asks the database, by the message |
| Two tenants with the same names and files, told "already taken" | Both are filled with the same data |
| A cache in a service, keyed without the tenant (flows, rate limits) | To write, with the services: two tenants with the same ids in turn |
| The archive: a hash guessed, or a file shared | To write: the same file, deleted by one, still there for the other |
| Metrics, logs and alerts that name another's partner | To write: no label made of a tenant's data on a shared endpoint |
| A backup restored for one customer that brings back another's | To write, with the export of one tenant |

**What no policy stops**: the services set their own turn. Someone who runs code in the api reaches
every tenant; the last test of the file shows it, so that nobody believes otherwise. Only A, and a
login for each tenant, which PostgreSQL's connections do not allow for many, hold against that.

## Questions for the founder

1. A first, and C when the number of customers asks for it: yes or no?
2. If C: may a customer ask for an installation of its own all the same (A), for a contract that wants
   it?
3. One region, one PostgreSQL for all, or one for each group of customers, so that an incident reaches
   some and not all?
4. What a customer may use at most (messages a day, files at once, storage): with the metering (#177).

## What would follow a yes to C

In this order, each a pull request that changes nothing for an installation with one customer: the
queries give the id of the environment (useful today); the functions change owner; the archive by
environment; the endpoints of the connectors in the database; the tenants and the policies; the turn
of each transaction; the fair share of the queues; the export of one tenant.
