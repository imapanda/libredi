# Pilot exit criteria

> **Decided on 2026-12-04**: the founder accepted the figures and the answers of
> [Decisions](#decisions). Tracked in [#162](https://github.com/imapanda/libredi/issues/162), part
> of the shadow pilot [#159](https://github.com/imapanda/libredi/issues/159).

The shadow pilot runs Libredi next to the EDI provider it would replace, on the same real
traffic, while the provider stays the one the business relies on. The pilot ends, and the switch
can be decided, when Libredi has given the same results as the provider long enough, on enough
messages, with every difference understood. This page says what "long enough", "enough" and
"understood" mean, how [`libredi compare`](../packages/cli/README.md#libredi-compare) checks it,
and what is done with a difference.

How to set the pilot up is in the [shadow pilot](pilot.md) kit, and how to run it day to day in the
[runbook](pilot-runbook.md). The real
messages, the files of both sides and the reports stay in the private pilot environment
([#160](https://github.com/imapanda/libredi/issues/160)): never on GitHub, never on a shared
server. What reaches GitHub is counts and decisions, without a partner name, a number or a value
taken from a real message.

## The criteria

All of them must hold at the same time, at the end of the pilot.

| # | Criterion | Requirement |
| --- | --- | --- |
| 1 | **Duration** | At least **4 consecutive weeks**, which include **one month end** (invoicing peaks, credit notes) and the busiest weekday of the business |
| 2 | **Volume** | At least **500 messages** in all, and for each message type in scope (orders, order responses, despatch advices, invoices and credit notes), at least **50**, or all of them if there are fewer |
| 3 | **Partners** | Every partner active during the pilot has sent or received at least **one message of each type** it exchanges; a partner with fewer than **10 messages** is listed by name in the private log |
| 4 | **Same files** | Every file the provider delivered to the ERP has its counterpart from Libredi, and the other way round: no file in one folder only |
| 5 | **Zero unexplained differences** | Every difference that `libredi compare` reported during the pilot is **fixed** or **explained and accepted** (see below), and the last **10 working days** have no difference at all apart from the accepted rules |
| 6 | **Nothing lost** | Every message the provider received was received by Libredi, and every acknowledgement (CONTRL, APERAK) that Libredi would have sent matches the one sent |

The figures are sized for a small business with a few partners. For more traffic, the duration
stays and the volume grows; for less, the duration grows until the volume is reached.

`libredi pilot report` computes all six from the reports of the days, the log of differences and
the pilot file, and its exit status is 0 only when they are all met ([the report](#the-report)).

## Checking with `libredi compare`

Each day, the ERP files of the day from both sides go in two folders of the private environment,
one per flow, and are compared:

```bash
libredi compare libredi/2030-10-15/ provider/2030-10-15/ \
  --flow flows/supplier-invoices/flow.yaml --pair-by header.INVOICE_NO \
  --sort line=LINE --json > reports/supplier-invoices/2030-10-15.json
echo $?   # 0: identical; 1: differences; 2, 3 or 4: the check itself did not run
```

- **Pairing.** By a reference the files hold (`--pair-by`), since the provider names its files its
  own way: the order, invoice or despatch number. A file with no reference, or with the reference
  of another, is reported as not readable and counts as a difference.
- **Normalization.** The byte order mark, the line endings, the padding, the decimal mark and the
  zeros that do not count are never differences, nor are two ways of writing a day that the format
  allows, or what it says stands for no value. Anything else is, and one exception: a number
  written with the other decimal mark where it may also be a thousands separator (`1.500` in a
  format with a decimal comma) is not read as a number, so `1.500` against `1,500` is a difference,
  with its reason in the report: it goes in the log like any other (#536). The report counts what
  was taken as equal, with examples from each column (`absorbed`), and `--no-rule numbers` or
  `--no-rule writing` makes it a difference.
- **Nothing compared is not a clean day.** Links to files are followed; subfolders and hidden
  entries are listed as not compared. Two folders with no file to compare end with status 1
  ("Nothing was compared"); a day without traffic is compared with `--allow-empty`, and its
  report says so (#535).
- **`--sort` and `--ignore` are rules of the pilot**, written once per flow in the private log with
  their reason ("the provider numbers lines from 0", "the creation time differs by nature"), and
  reviewed at the end. A column ignored without a written reason fails criterion 5.
- **The JSON reports are kept** for the whole pilot: they are the evidence. Criterion 4 is the
  `onlyOurs` and `onlyTheirs` counts of the summary; criterion 5 is every `different` and
  `unreadable` file being in the log of differences.
- The exit status only says whether the day is clean. `libredi pilot day`, below, runs the
  comparison of every flow each day and keeps the reports.

### Every day: `libredi pilot day`

A pilot file, in the private environment, names the flows of the pilot, the two folders of each
and the rules, each with its reason (a rule without one is refused, as criterion 5 wants). The
names below are fictitious:

```yaml
reports: reports              # where the reports of each day go
timeZone: Europe/Paris        # which day a file belongs to
flows:
  - name: supplier-invoices
    flow: flows/supplier-invoices/flow.yaml
    ours: libredi/supplier-invoices     # the folder Libredi delivers to, in the pilot
    theirs: provider/supplier-invoices  # the copy of what the provider delivered
    pairBy: header.INVOICE_NO
    sort:
      - { records: line=LINE, reason: the provider numbers lines from 0 }
    ignore:
      - { column: header.CREATED, reason: the time of creation differs by nature }
  - name: retail-acknowledgements
    edifact: [CONTRL]                   # EDIFACT messages of these types, instead of ERP files
    ours: libredi/retail-out
    theirs: provider/retail-out         # the copy of what the provider sent the partner
    mayBeEmpty: the partner sends about two orders a week
```

**EDIFACT messages** (criterion 6: the CONTRLs; and the despatch advices, invoices and order
responses for the partners) are compared with
[`libredi compare-edifact`](../packages/cli/README.md#libredi-compare-edifact), message by message
and element by element. What may differ between two tools, such as the control references and the
time an interchange was written, is taken as equal by rules that each have a name; the summary says
how often each was used, and the report of the flow has every pair of values. A rule is turned on or
off with its reason (`rules`), and a place left out with its own (`ignore`). Several flows may read
the same folders, one per type of message: the summary names the messages that no flow compares.

Each morning, cron compares the day before, with the cron lines of
[the pilot kit](pilot.md#every-day) (nothing mailed, what it prints kept in `reports/cron.log`).

- **The files of a day** are those of `<folder>/<date>/` when the folder has one, else the files of
  the folder last modified that day, in the time zone of the pilot file. They are copied into
  `reports/<date>/<flow>/ours/` and `theirs/`, as they were compared, and compared with
  `libredi compare --allow-empty` and the rules of the flow (a day without files is dealt with
  below). What a folder of the day holds and is not a file (a subfolder, a hidden file, a link to
  no file) is not compared, and the summary counts it, flow by flow: move what belongs to the day
  into its folder. A file still being written is compared as it was copied: compare the day again
  once it is whole.
- **The reports of the day**: `reports/<date>/<flow>.json` (the report of `libredi compare --json`,
  the evidence of criteria 4 and 5), and `summary.json` and `summary.md`: for each flow, the
  counts, the rules and their reasons, and **the working days in a row without a difference**,
  this one included, which criterion 5 needs to reach 10. Saturdays and Sundays do not count and
  are not read: a difference found on one is dealt with like any other, without ending the run
  (unless it is Libredi's fault: the report starts the count again, whatever the day). A
  working day with no summary ends the run, and so does a run that stopped half-way, which leaves
  none; a day on which every flow has nothing to compare, as the pilot file says (a public holiday),
  proves nothing: it neither counts nor ends the run.
- **A day is compared once it is over**: before that, it is *not confirmed*. When a flow joins the
  pilot file, the days before are compared again with it: until then, they say nothing of it, and
  end the run.
- **What was not compared is never identical** (#669): a working day is *not confirmed*, which ends
  the run of clean days, while something of it was left aside and nobody said why. Look at it, say
  what you found in the pilot file, and compare the day again:
  - a flow with nothing to compare on either side (no file, or no message of its types): two feeds
    that stopped, or two folders that are not the right ones, look so.
    `quiet: [{ date: 2030-10-15, reason: … }]` in the flow explains that day, and at the top of the
    file it does for every flow (a public holiday); `mayBeEmpty: <reason>` is for a flow that often
    has nothing;
  - an entry of the day that is no file to compare (a subfolder, a hidden file, a link to nothing),
    or a file of that day left next to the folder of the day: move it;
  - messages of a type that no flow compares: add a flow, or say why not with
    `notCompared: [{ type: APERAK, reason: … }]`.
- **The exit status** is 0 when every flow is identical, or has nothing to compare as expected, 1
  when one differs or something was not compared without a reason, 3 when the pilot file cannot be
  read or a flow could not be compared (its folders are missing, its flow is not valid):
  `summary.json` says why; 4 when the reports cannot be written, or another run compares the same
  day (it holds `reports/.run-<date>/`, which a run that was killed leaves behind: remove it). The
  command prints the summary of the day: counts and rules only, so the reason, which can name a
  file, stays in `summary.json` (`--json` prints that, reasons included).
- **A day is compared again** with `--date 2030-10-15`, once a late file has come in or a fix is
  made (the category *Timing*, or *Libredi is wrong*): its reports are replaced. The days after keep
  the count they were given when they were compared: compare the latest day again to bring its
  count up to date.

The summary holds counts and the rules, never a value of a file; the reports of each flow hold the
values, and stay in the private environment. The folders compared may not be inside the reports
folder.

## What is done with a difference

`libredi pilot day` keeps every difference it finds in `reports/<date>/differences.json`, with an
id, the date, the flow, the document, the place and the two values, and keeps it still when the day
is compared again and it is gone. Gone means that both sides have the message, and it is right. A
message whose files were taken away since keeps its differences: put the files back, and compare the
day again. The one exception is a message that only Libredi had and should not have written: to take
it away is how that is fixed, and someone else than the author of the entry has to agree that it
was. Each one goes in the log of differences of the private environment (`log` in the pilot file)
the day it appears: a YAML file, whose entries name the differences they explain by their ids, with
the category below, the reason, who wrote it and who agreed. `libredi pilot differences` lists those
that are not settled, and writes the entries to fill in.

```yaml
- ids: [d-0123456789ab, d-0f1e2d3c4b5a]
  category: provider    # libredi, provider, convention, timing or open
  reason: it rounds the tax of each line; the sum of the lines is ours
  author: A. Example
  agreedBy: B. Example
```

| Category | What it means | Decision |
| --- | --- | --- |
| **Libredi is wrong** (`libredi`) | A mapping, a format or the engine gives a wrong value | Fixed in Libredi, with a regression fixture made of **fictitious** data that shows the case; the day is compared again after the fix |
| **The provider is wrong** (`provider`) | The provider's value is the wrong one (a rounding, a truncated name) | Explained and accepted, with the evidence (the EDIFACT value); the business is told if it matters |
| **A convention** (`convention`) | Both values are right, written differently (a code list, an empty column against a zero) | Either Libredi follows the provider's convention, or a rule is written in the pilot file with its reason |
| **Timing** (`timing`) | The two sides did not process the same messages that day (a late file) | The day is compared again once both sides have the message; not a difference if it then matches |
| **Not understood** (`open`) | None of the above, yet | Stays open: the pilot cannot end while one is open |

A difference is **explained** when its category and decision are written and someone other than
the person who wrote them agreed. "Explained" is not "accepted" for the category "Libredi is
wrong": that one is fixed.

## The report

```bash
libredi pilot report pilot.yaml; echo $?     # 0: every criterion is met; 1: one is not
```

It reads what the pilot file says under `criteria`:

```yaml
log: differences.yaml
criteria:
  start: 2030-10-01              # the first day; those before do not count
  busiestWeekday: monday
  types: [ORDERS, INVOIC]        # the message types in scope
  partners:                      # each with the types it exchanges, in either direction, and the
                                 # folder that the copies of its files come into
    - { name: retail, exchanges: [ORDERS, INVOIC], inbound: inbound/retail }
    - { name: wholesale, exchanges: [INVOIC], sendsNothing: it orders by telephone,
        noAcknowledgements: it reads none }
  alone: C. Example              # only for who works alone: may agree with their own explanations
```

and, for each flow, its `partner`. For each criterion it says met or not met, why, and which files
show it. Nothing is taken for granted: what cannot be established is not met. It lists the folders
of both sides again, as a file that came in after the comparison of its day is in no summary.

| # | How it is computed |
| --- | --- |
| 1 | The days from `start` to the last one compared (or `--until`): at least 28, each working day compared once it was over, with every flow of the pilot file, files on the last working day of a month that ended, and on one of the busiest weekdays. Without `--until`, no later day has files that were not compared |
| 2 | The messages that both sides have, by type: a file of the ERP counts as one message. A type with fewer than 50 is met when no message of it is on one side only |
| 3 | For each partner, at least one message of each type of `exchanges`; those with fewer than 10 in all, acknowledgements apart, are named |
| 4 | No day has a file or a message on one side only, one that cannot be read or compared, a file that came in since and that no comparison has, files of a day to come (another year, for instance), files in a folder that is no day (but `replaced/`, for what a fix made again), a type that no flow compares, or a flow with nothing to compare that nobody explained |
| 5 | Every difference ever reported is settled (above), every entry of the log is about one of them, no day was compared with a rule that the pilot file no longer has, nor with other folders, types of messages or pairing than it has now, and the last 10 working days are identical. A day with a difference of the category "Libredi is wrong", a Saturday too, starts them again, even fixed since. No day was compared with a rule turned off since. The clean days are those of now, with files within 7 days of the last one, and no later day that was compared is other than clean |
| 6 | For each partner, acknowledgements were compared (or `noAcknowledgements` says why not) and their differences are settled; no copy waits in the `inbound` folder of a partner, nor is in its `error/` (`sendsNothing` says why a partner has none); Libredi gave no reference twice to a recipient, on any two days |

It is written in `reports/end/`: `report.md` and `report.json` for the private environment, and
`outside.md`, with counts only. It ends with what no file says, for a person to confirm: that every
partner and type is in the pilot file, that the copies are complete, that nobody changed a mapping
in the last ten working days.

## Recording the end of the pilot

At the end, `reports/end/` is the record, in the private environment: the dates, the counts per
message type and per partner, the rules, the differences by category, and whether each criterion
holds. `outside.md`, without any real data, goes in
[#162](https://github.com/imapanda/libredi/issues/162), read once more by the person who pastes it.
The switch itself is decided by the founder from it.

## Decisions

- **The figures**: 4 weeks, 500 messages, 50 per type, 10 clean working days, as in the table.
- **What is in scope**: every message type Libredi handles when the pilot starts, for the partners
  the founder names then. Their names stay in the private environment.
- **The acknowledgements are compared** (criterion 6), CONTRL and APERAK as much as the ERP files:
  they are what a partner sees of Libredi.
- **Who agrees with an explanation**: someone other than the person who wrote it. When the founder
  works alone, the founder agrees; a difference that changes a file the business reads is also
  agreed by the business that uses it.
- **When a criterion fails at the end**, the pilot goes on for two more weeks, at the end of which
  every criterion must hold. A difference of the category "Libredi is wrong" found during the last
  10 working days starts the count of clean days again.
