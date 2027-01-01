# Tutorial: a first order converted to CSV

From a clean machine to an EDIFACT order turned into the CSV file of an ERP, with the command line
and one of the reference flows, then how to read and check the mapping that does the work. About
twenty minutes. Everything here is fictitious: the parties, the products and the ERP.

Every command and every output of steps 1 to 5 below was checked again on `main` on 12 December
2026, against the real D.96A directory; the console of step 6, on 4 December. Nothing here needs
Docker or a database: the command line works on files, and the
console runs from the clone with an api in memory.

You will:

1. install the command line;
2. build the definitions of the UN/EDIFACT directory D.96A;
3. check an ORDERS message;
4. convert it to the order file of the ERP;
5. read the mapping, run its fixtures, and see what a mistake looks like;
6. open the same mapping in the console's editor, and watch its fixture as you change it.

The [install guide](install.md) and the [CLI README](../packages/cli/README.md) have every option;
this page takes one path through them.

## 1. Install the command line

You need Git, Node.js 26.15.1 and pnpm 12.15.0, on Linux, macOS or Windows. The versions are
pinned: pnpm refuses another major version of Node.js.

```bash
npm install --global pnpm@12.15.0
git clone https://github.com/imapanda/libredi.git
cd libredi
pnpm install
pnpm --filter @libredi/cli libredi --help
```

The last command lists the commands: `inspect`, `convert`, `compare`, `test`, `flow import` and
`registry build`. There is no package to install yet: the program runs from the clone, and every
command below is run from its root folder.

## 2. Build the D.96A registry

To read a message, Libredi needs the definitions of its directory: which segments an ORDERS has,
in which groups, and what each element holds. These come from the UN/ECE, whose licence does not
allow Libredi to ship them modified, so each installation downloads the official files and builds
its own registry ([ADR 7](adr/0007-standards-licensing.md)).

```bash
pnpm --filter @libredi/cli libredi registry build --directory D96A
```

```text
D96A: 125 messages written to /home/you/.local/share/libredi/registry/d96a.json (archive from download)
```

The archive is checked against a SHA-256 pinned in the code before it is used. The registry is
written outside the clone, in `~/.local/share/libredi/registry` (or `$XDG_DATA_HOME/libredi/registry`),
and must never be committed. On a machine that cannot reach `unece.org`, download `d96a.zip`
elsewhere and give its folder with `--offline <folder>`: see the
[registry generator](registry-generator.md#offline-mode).

## 3. Check the order

The reference flow [`examples/flows/orders-to-csv`](../examples/flows/orders-to-csv) reads the
orders of a fictitious distributor. Its fixture `po-0100.edi` is an order of three lines:

```bash
pnpm --filter @libredi/cli libredi inspect examples/flows/orders-to-csv/fixtures/po-0100.edi \
  --registry ~/.local/share/libredi/registry
```

```text
examples/flows/orders-to-csv/fixtures/po-0100.edi: 793 bytes, 1 interchange, 1 message
Result: valid
Checked against the registry of D.96A (UN).

Contents
Interchange 1: IC000101, 9520000000011:14 -> 9520000000035:14 (syntax UNOA:3, UNA string)
    1  UNB  1=UNOA:3  2=9520000000011:14  3=9520000000035:14  4=301015:0830  5=IC000101
  Message 1: ORDERS D.96A (UN), reference 1, 27 segments
    2    UNH  1=1  2=ORDERS:D:96A:UN:LBR001
    3    BGM  1=220  2=PO-0100  3=9
    ...
   11    LIN  1=1  3=9520000010010:EN
   12    PIA  1=1  2=SUP-001:SA
   13    IMD  1=F  3=:::SAMPLE BISCUITS 200G
   14    QTY  1=21:12:PCE
   15    PRI  1=AAA:1.00
    ...
```

Each segment is shown with the number of each element that has a value. A file with problems
gets the code, the place and what to do for each one, as the
[validation errors](validation-errors.md) page lists them; the exit status is then 1.

## 4. Convert it to the order file of the ERP

A flow ([`flow.yaml`](../examples/flows/orders-to-csv/flow.yaml)) puts three things together:
the message it reads, the mapping that turns it into a canonical order, and the format of the
ERP file that the canonical order is written into.

```bash
pnpm --filter @libredi/cli libredi convert examples/flows/orders-to-csv/fixtures/po-0100.edi \
  --flow examples/flows/orders-to-csv/flow.yaml \
  --registry ~/.local/share/libredi/registry > orders.csv
cat orders.csv
```

```text
H;order;1;PO-0100;2030-10-15;2030-10-22;EUR;9520000000011;SAMPLE RETAIL SA;9520000000035;9520000000028
L;1;9520000010010;SUP-001;SAMPLE BISCUITS 200G;12;PCE;1,00
L;2;9520000010027;SUP-002;SAMPLE JUICE 1L;24;PCE;2,50
L;3;9520000010034;SUP-003;SAMPLE COFFEE 250G;6;PCE;12,00
```

One H row for the order, one L row for each line, separated by semicolons, with a decimal comma,
in UTF-8 with a byte order mark and CRLF line endings, as the ERP format
([`orders.csv.yaml`](../examples/flows/orders-to-csv/orders.csv.yaml)) asks. The file is
validated before it is converted: a message with errors is not converted, and nothing is written.

The flow also holds the file this order should give. `libredi compare` reads both as the ERP format
describes them, and compares them field by field:

```bash
pnpm --filter @libredi/cli libredi compare orders.csv \
  examples/flows/orders-to-csv/fixtures/po-0100.orders.csv \
  --flow examples/flows/orders-to-csv/flow.yaml
```

```text
orders.csv / po-0100.orders.csv: identical (4 records)
```

`compare` is also how a pilot checks Libredi against the tool it replaces: the same messages, the
ERP files of both, every difference listed ([pilot exit criteria](pilot-exit-criteria.md)).

## 5. Read and check the mapping

The mapping, [`orders.mapping.yaml`](../examples/flows/orders-to-csv/orders.mapping.yaml), says
how each field of the canonical order is computed from the message, with a
[JSONata](https://jsonata.org) expression:

```yaml
documentNumber:
  expression: BGM.e2
lines:
  forEach: SG25
  fields:
    lineNumber:
      expression: $number(LIN.e1)
    unitPrice:
      fields:
        amount: { expression: 'SG28.PRI.e1[c1 = "AAA"].c2' }
```

Read it with the message beside it:

- A segment is named by its tag (`BGM`), a group by its number in the directory (`SG25`, the line
  of an ORDERS in D.96A), an element by its position (`e2`), a component by its position in the
  element (`c1`). `BGM.e2` is the order number, `PO-0100`.
- `forEach: SG25` makes one line of the canonical order for each line group of the message; the
  expressions under it read that line.
- `SG28.PRI.e1[c1 = "AAA"].c2` is the price whose qualifier is `AAA`, in the price group `SG28`
  of the line.

The groups and positions are those of the registry, so they change from one directory to another:
the line of an ORDERS is `SG25` in D.96A and `SG28` in D.01B. The
[mapping reference](mapping-reference.md) explains the layout and has a JSONata cheat sheet.

A field may say how sure its author is (`confidence`) and where the specification describes it
(`specRef`): a field of low confidence must be reviewed by a person before the flow reaches
production.

The mapping carries its own fixtures: a message as input, and the canonical document it must give.
Run them:

```bash
pnpm --filter @libredi/cli libredi test examples/flows/orders-to-csv/orders.mapping.yaml
```

```text
orders.mapping.yaml: Distributor orders (EDIFACT ORDERS D.96A) to canonical order, version 1
pass an order of one line, with a contract reference
Result: the fixture passes.
```

Now make a mistake on purpose. In `orders.mapping.yaml`, change the qualifier of the price from
`AAA` to `AAB`, and run the fixtures again:

```text
FAIL an order of one line, with a contract reference
  lines[0].unitPrice: missing, expected {"amount":"1.00"}
Result: 1 of 1 fixture fails.
```

The exit status is 1 (pnpm adds a few lines of its own to say that the command failed), and the
difference names the field and what was expected. Put `AAA` back
(`git checkout examples/flows/orders-to-csv/orders.mapping.yaml`) and remove `orders.csv`.

## 6. Review the mapping in the console

The console has a mapping editor made for reviewing a mapping, often one drafted by an AI
assistant: every field with its expression and how sure its author was, and the fixtures run in
the browser, with the code of the translator, as you change it. It needs the api only to sign in.

Create the `.env` file of the installation, with a first admin token, then start the api and the
console, each in its own terminal:

```bash
scripts/init-env.sh
LIBREDI_ADMIN_TOKEN=$(grep '^LIBREDI_ADMIN_TOKEN=' .env | cut -d= -f2) PORT=8080 \
  pnpm --filter @libredi/api dev
```

```bash
pnpm --filter @libredi/web dev
```

Open <http://localhost:5173>, paste the token (the value of `LIBREDI_ADMIN_TOKEN` in `.env`) and
sign in. Then, in **Mappings**:

1. *Open a mapping file*: `examples/flows/orders-to-csv/orders.mapping.yaml`. The page says
   *45 fields, 0 with low confidence* and *The mapping follows the contract*, and the preview says
   *The output is what the fixture expects*.
2. Click the field `amount`, under `lines` and `unitPrice`. Its expression is checked as you type;
   Ctrl+Space offers the names of the fixture's input at that place.
3. Change `AAA` to `AAB`, as in step 5. The preview now shows *1 difference with what the fixture
   expects*: `lines[0].unitPrice`, missing from the output.
4. Put `AAA` back. *Download* saves the reviewed file; the console does not store mappings yet.

The api keeps its tokens in memory: they are lost when it stops, and the bootstrap token of `.env`
works for 24 hours. Stop both with Ctrl+C. The [console guide](console.md#mappings) describes the
rest of the editor.

## Where next

- Write the mapping of your own partner: start from a reference flow of
  [`examples/flows`](../examples/flows) that reads the same message, and follow
  [partner onboarding](partner-onboarding.md).
- Describe the files of your own ERP, from a sample: [describing an ERP file](erp-files.md).
- A partner that bends the standard (a longer reference, its own codes) is described by
  [partner overrides](partner-overrides.md), not by changing the registry.
- Use the same commands from an AI assistant with the [local MCP server](mcp-local.md).
- Something went wrong: [troubleshooting](troubleshooting.md).
