# Pilot runbook

For the person who runs the [shadow pilot](pilot.md) day by day: what to check before the first real
file, the ten minutes of each morning, what to do with a difference, how real data stays off GitHub,
and when to stop. The set-up is in the [pilot kit](pilot.md), the criteria in the [pilot exit
criteria](pilot-exit-criteria.md). Commands run in `/srv/pilot`, with the `libredi` alias of the
kit.

| When | Section |
| --- | --- |
| Before the first real file | [Day 0](#day-0) |
| Each morning, about 10 minutes | [Each morning](#each-morning) |
| The two sides differ | [A difference](#a-difference) |
| Always | [Real data stays off GitHub](#real-data-stays-off-github) |
| Something is wrong | [When to stop](#when-to-stop) |
| The criteria hold, or never will | [The end](#the-end) |

## Day 0

Every line holds before the first copy of a real file comes in. Write the date and who checked in
the private log.

| # | Check | How | It holds when |
| --- | --- | --- | --- |
| 1 | The tools work here | [Rehearse](#rehearse), with and without the mistakes | The report names the two mistakes, and none with `--clean` |
| 2 | The disk is encrypted, the folder is yours | `lsblk -o NAME,FSTYPE,MOUNTPOINT`, `stat -c '%a %U' /srv/pilot` | `crypto_LUKS` under it, `700` and you |
| 3 | Nothing can reach anyone | `libredi/scripts/check-shadow.sh` | It ends with `OK: in shadow mode, nothing reaches anyone` |
| 4 | No secret of a partner, a mailbox or the ERP is on the machine | `ls libredi/config/secrets`, and the endpoints of the console | The intake token only |
| 5 | The copies are copies | Who makes them, from where, how often | Libredi empties its own folder, never the provider's or the partner's |
| 6 | The flows are those of production | Console, **Flows**, environment production | Each is promoted, its fixtures pass |
| 7 | The pilot file is complete | `libredi pilot day pilot.yaml`, then `libredi pilot report pilot.yaml` | Neither ends with status 3: folders, flows, `log` and `criteria` are read |
| 8 | Every type of message has its flow | `criteria.partners` of `pilot.yaml`, against what the partners exchange | One flow for each partner and type, the CONTRLs included |
| 9 | The comparison runs by itself | `crontab -l`, and `reports/cron.log` the next morning | The summary of the day before is there |
| 10 | The backups are encrypted, and one was restored | [Backup](backup.md#verify) | `verify-backup.sh` says so |
| 11 | A commit does not take a real file | The hook of [Real data stays off GitHub](#real-data-stays-off-github), in each checkout you work in | It refuses a file named `pilot.yaml`, and a text with `NAD+BY+` and thirteen nines |
| 12 | Two people are named | Who explains the differences, who agrees | Both know this page |

`criteria.start` in `pilot.yaml` is the first day whose files both sides have whole: the next
working day, usually. Days before it do not count.

### Rehearse

Four weeks of a pilot on fictitious files, in a folder of its own: Libredi's side is made by its own
engine, the provider's by a second program that writes the same documents its own way, and is wrong
twice.

```bash
cd /srv/pilot/cli
pnpm --filter @libredi/cli rehearse /srv/pilot/rehearsal --registry /srv/pilot/registries
pnpm --filter @libredi/cli rehearse /srv/pilot/rehearsal-clean --registry /srv/pilot/registries --clean
```

The first lists two differences, a quantity of an order and a tax of an invoice, and its report says
that criterion 5 is not met. The second has no difference, and its report says that every criterion
is met. Look at `rehearsal/reports/` to know the files of a real day, then delete both folders.

## Each morning

The comparison of the day before has run ([the cron job](pilot.md#every-day)). In this order, and
stop at the first thing that is not as it should be:

1. **Nothing leaves** (half a minute): `libredi/scripts/check-shadow.sh`. Anything but `OK`:
   [stop](#when-to-stop).
2. **The day** (one minute): `cat reports/$(date -d yesterday +%F)/summary.md`. On a Monday, the
   three days before it.
   - *identical*: the count of working days grows.
   - *not confirmed*: something was not compared. Look at both folders, then say why in `pilot.yaml`
     (`quiet`, `mayBeEmpty`, `notCompared`), or put the file where it belongs.
   - *not compared*: `summary.json` says why.
   - No summary: `reports/cron.log`.
3. **The messages** (two minutes): the console, **Messages**, failed first, and the dead letters.
   No alert is sent in shadow mode: this is where a message that Libredi refused shows. It is also
   an *only in theirs* of the comparison.
4. **The copies** (half a minute): `ls inbound/*/ inbound/*/error/`. A file still waiting, or in
   `error/`, was not taken in: criterion 6.
5. **The differences** (the rest): `libredi pilot differences pilot.yaml`, and the next section.
   Settle those of the day the same day, while both sides can still be asked.

After a fix, an explanation in `pilot.yaml` or a late file, compare the day again:
`libredi pilot day pilot.yaml --date <the day>`, then the last day, for its count.

Once a week: `libredi pilot report pilot.yaml` says how far the criteria are, and `df -h /srv/pilot`
how much room is left. The shadow folder and the reports are never emptied for you.

## A difference

`libredi pilot differences` groups them by flow and by place: a place that many documents share has
one cause, usually. For each group:

1. **Look at both values**, in the source: the partner's file (`inbound/<partner>/done/`) for what
   comes in, the ERP's file for what goes out. The source says who is right, never the habit of the
   provider.
2. **Decide** with the [categories](pilot-exit-criteria.md#what-is-done-with-a-difference):

   | What you see | Look first at | Category, usually |
   | --- | --- | --- |
   | A value differs | The source; then the mapping of the flow, and the partner's specification | `libredi` or `provider` |
   | Both values mean the same, written otherwise | Whether a [rule](../packages/cli/README.md#libredi-compare-edifact) says so, and only that | `convention`, and a rule with its reason |
   | *Only in theirs* | The console, for a message that failed; `inbound/`, for a copy that never came | `libredi` or `timing` |
   | *Only in ours* | Whether the provider had an outage, or refuses such a message | `timing` or `provider` |
   | *Moved* | Whether the order says something (the lines of a text) or not | `convention`, with `qualified-order` |
   | *Envelope*, *not readable* | The whole file: `libredi inspect` for an EDIFACT file; for a file of the ERP, the line that the report of the flow names. While a file cannot be read, criterion 4 is not met, explained or not: what else differs in it is not known | `libredi` or `provider` |

3. **Write it down**: `libredi pilot differences pilot.yaml --yaml` prints the entries to fill in
   and to add to `differences.yaml`, with the ids. An entry covers those ids and no other: a value
   that changes is a new difference.

   ```yaml
   - ids: [d-0123456789ab]
     category: provider
     reason: it rounds the tax of each line; the sum of the lines is ours
     author: A. Example
     agreedBy: B. Example
   ```

4. **Act**: `libredi` is fixed (a new version, tried in test, promoted), with a fixture of
   fictitious data that shows the case, and `timing` waits for the late file; the day is then
   compared again, with the message on both sides, and the difference must be gone. `provider` and
   `convention` need someone else to agree.

When you are not sure, the category is `open`. The pilot cannot end while one is open, which is its
purpose.

A rule is the last resort. Before you write one, think of the worst value it would let through, and
name the narrowest place. The report of each day says what every rule took as equal (`absorbed` in
`reports/<date>/<flow>.json`; for ERP files, how often in each column, with the first 20 pairs):
read it the first days.

## Real data stays off GitHub

The files of the pilot, its reports, its `pilot.yaml` and its log of differences hold the business
of real companies. They stay on the pilot machine ([rules](pilot.md#rules-for-real-data)).

- `libredi pilot` refuses to run on folders that are in a Git checkout.
- `scripts/check-real-data.mjs` refuses the names of a pilot's files, archives and office documents,
  and any file with an EDIFACT segment whose party is not fictitious (a number that is not of the
  GS1 prefix 952). CI runs it on every pull request, when the file is on GitHub already: make it the
  pre-commit hook of each checkout you work in.

  ```bash
  ln -s ../../scripts/check-real-data.mjs .git/hooks/pre-commit
  ```

  It sees the obvious only. An ERP file, a name without a number or a price looks like any other,
  and a hook is easily skipped: the rule is to work on real files nowhere near a checkout.
- A bug found on a real file is reported with a fictitious one that shows it: the same segments,
  GLNs, names and amounts of your own making. Never a screenshot of the console, a log or a report.
- An issue gets counts: `libredi pilot report pilot.yaml --outside` prints what may leave the
  machine, counts and types of messages, without a name, a date, a document or a value. Read it
  before you paste it, and paste nothing else of `reports/`.

**If real data got out** of the machine:

1. Into a commit that was never pushed: take it out of the commit, run the check again, and go on.
   Nobody else has it.
2. Pushed, in an issue, in a chat: it is out, and deleting it does not undo that. A closed pull
   request, a deleted branch and a rewritten history leave the commit readable by its number, in the
   forks, the caches and the logs of CI. Push nothing over it. Write down what, where and when.
3. The same hour, tell the maintainers [in private](../SECURITY.md), who ask GitHub to purge it, and
   the person in charge of personal data in your company: the names of people are personal data, and
   the time to notify may run from now. They decide, not this page.
4. The companies named in the files are told by who owns the relation with them.

## When to stop

Stop first, understand next: `docker compose stop connectors` in `/srv/pilot/libredi`. The provider
goes on, so nothing is lost for the business, and the copies made meanwhile are taken up later
([a pause](pilot.md#stopping)).

| Stop at once when | Then |
| --- | --- |
| `check-shadow.sh` finds a problem | Find what changed (`.env`, `compose.override.yaml`, an upgrade). Start again only once it says `OK` |
| A partner, the ERP or a mailbox received anything from Libredi | Tell them. It is a fault of the shadow mode: report it [in private](../SECURITY.md), with no real data |
| Files go missing at the provider, a partner or the ERP | Libredi polls a folder that is no copy: take the endpoint out |
| Real data is found anywhere else than on the machine, a checkout included | [If real data got out](#real-data-stays-off-github) |
| The disk is nearly full, or not encrypted any more | A file that cannot be written whole is no evidence |
| The provider changes its own exchanges (a migration, new formats) | Wait for the end of it: two things that move cannot be compared. `criteria.start` moves to the first day after |

A difference, even a serious one, is no reason to stop: finding it is what the pilot is for. Nor is
a morning that was missed: compare the days one by one with `--date`.

## The end

`libredi pilot report pilot.yaml` computes each criterion, says met or not met, why, and names the
files that show it. It is written in `reports/end/`, and its exit status is 0 only when all six are
met.

- **Met**: confirm the lines at the end of the report, which no file can, then put what `--outside`
  prints in [#162](https://github.com/imapanda/libredi/issues/162), once someone else has read it.
  The founder decides the switch from it; then the [go-live checklist](go-live-checklist.md), on the
  machine of production: another installation than this one, which never leaves [shadow
  mode](pilot.md#shadow-mode).
- **Not met at the planned end**: two more weeks, at the end of which every criterion must hold.
- **Not met after that**: stop and think again. The same place that differs each week, or a partner
  whose messages are too few, will not change by waiting. Say which criterion, why, and what would
  have to change, in #162, with counts only.

Either way, [close the pilot](pilot.md#stopping): the evidence in an encrypted archive, everything
else deleted.
