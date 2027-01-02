# Directories and subsets

Which UN/EDIFACT directory a partner uses, which ones Libredi reads, and why it ships neither the
directories nor EANCOM.

## Which directory a message is in

The third to the fifth component of `UNH` say it: `UNH+1+ORDERS:D:96A:UN:LBR001'` is an ORDERS of the
directory `D`, `96A`, of `UN`. What follows is a code of the partners' own group, which names their
subset of it. `libredi inspect <file>` shows both.

Retail works with two of them, whose messages these are:

| GS1 calls it | UN/EDIFACT directory | Syntax |
| --- | --- | --- |
| EANCOM 1997 | D.96A | 3 |
| EANCOM 2002 | D.01B | 3, sometimes 4 |

Where a partner offers both, most still use D.96A
([research](research/standards.md#directories)).

## What Libredi does with each

| Directory | Registry | A message in it |
| --- | --- | --- |
| D.96A, D.01B | Built on your machine by `libredi registry build` ([how](registry-generator.md)) | Checked whole, read by mappings, written |
| Any other | `libredi registry build --directory D97A` refuses, and names the two above | Only its envelope is checked (`MESSAGE_NOT_CHECKED`), and no mapping reads it |

Five more directories wait only for the checksum of the official file: see
[#954](https://github.com/imapanda/libredi/issues/954), and say there which one you need.

## The same message in two directories

A mapping names the groups of a message by their number, and the number of a group changes from one
directory to another. So a mapping is written for one directory, and a partner that moves to another
needs a second one. The reference flows are for D.96A. This is the group that holds one line:

| Message | Opened by | D.96A | D.01B |
| --- | --- | --- | --- |
| ORDERS | `LIN` | `SG25` | `SG28` |
| ORDRSP | `LIN` | `SG26` | `SG26` |
| ORDCHG | `LIN` | `SG26` | `SG27` |
| DESADV | `LIN` | `SG10.SG15` | `SG10.SG17` |
| RECADV | `LIN` | `SG16.SG22` | `SG16.SG22` |
| INVOIC | `LIN` | `SG25` | `SG26` |
| PRICAT | `LIN` | `SG16.SG33` | `SG17.SG36` |
| INVRPT | `LIN` | `SG9` | `SG9` |
| SLSRPT | `LIN` | `SG5.SG7` | `SG6.SG8` |
| REMADV | `DOC` | `SG4` | `SG5` |
| IFTMIN | `GID` | `SG18` | `SG18` |

Other things move too, and a mapping written for D.96A must be read again line by line:

- **The number of the document** (`BGM`, second element) is a value in D.96A and a composite in D.01B:
  `BGM.e2` becomes `BGM.e2.c1`.
- **The quantity of an INVRPT** opens its group in D.96A, and follows an `INV` in D.01B.
- **A number may become a text**: the quantity (`6060`) is a number in D.96A and a text in D.01B, where
  a decimal comma stays as the partner wrote it
  ([pitfalls](mapping-reference.md#jsonata-cheat-sheet)).

To move a mapping, copy it, change `flow.message.version`, and run `libredi test` on fixtures made
from samples of the new directory ([samples](partner-onboarding.md)).

## Why there is no EANCOM in the box

EANCOM is the subset of UN/EDIFACT that GS1 writes for retail: fewer segments, fewer codes, and rules
on how to use them. Libredi reads and writes the messages, and ships none of the manuals, and no list
of segments or codes taken from them:

- **GS1 holds the copyright.** Its manuals may be kept and printed for your own use, and not given
  to others without its written approval. A file that a program reads, made from them, is a copy too.
- **The national profiles** and **your partner's guide** have their own owners and the same answer.
- **The UN/EDIFACT directories** may not be changed and distributed either, which is why the registry
  is built on your machine ([ADR 7](adr/0007-standards-licensing.md)).

An EANCOM message is a valid message of its directory, so it passes the checks of D.96A or D.01B as
it is. What the directory does not know is the narrower rule: a code that EANCOM does not use, or a
segment that it requires.

**Write these rules yourself, from your own copy of the guide**, for the messages and the fields you
use. Most partners need less than a page:

1. Put what the partner requires, limits or adds in a [partner override](partner-overrides.md): a
   segment that must be there, a shorter order number, a code of its own, the codes it refuses.
2. Keep the file with your partner's configuration. It is yours: do not publish it if the guide is
   not.
3. Check the partner's samples with it, then a message that breaks one of its rules
   ([partner onboarding](partner-onboarding.md)).

"EANCOM" is a trademark of GS1, used here only to say what it is.
