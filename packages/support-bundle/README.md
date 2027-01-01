# @libredi/support-bundle

The rules of `scripts/support-bundle.sh`: what goes in an archive that the person who runs Libredi sends
to someone who helps them ([operations](../../docs/operations.md#a-support-bundle)). The script gathers;
this package redacts everything it gathers, then reads the result once more.

It has **no dependency**, and uses the syntax of TypeScript that Node.js runs as it is: the script runs
`src/main.ts` from the files of the release, in the image of the api, in a container without a network.

| File | What it does |
| --- | --- |
| `src/known.ts` | The values the installation knows (its secrets, the names of its partners...), found in one pass whatever their number, in any case and in the usual encodings |
| `src/text.ts` | The shapes of secrets, addresses and documents, for free text |
| `src/logs.ts` | A log line: the fields of a list, and nothing else. PostgreSQL's lines lose what they quote |
| `src/config.ts` | `.env`, the JSON files of the configuration folder, `compose.override.yaml`: their structure |
| `src/scan.ts` | The last look at the files of the bundle |
| `src/lines.ts` | The lines of a stream, each cut at a length: the memory it takes does not depend on what was logged |
| `src/main.ts` | The program: `log <service>`, `env`, `json`, `yaml`, `text`, `names`, `scan <folder>` |

## The rules

1. **What is not on a list is removed.** A field that a service starts to log is removed until it is
   added to `src/logs.ts`, and a setting until it is added to `src/config.ts`. Add one only when its
   values are words of the code or ids made by Libredi, never when they come from a document, a partner
   or a person.
2. **A secret is found by its value first**, then by its shape. A new kind of secret needs both: where
   the script finds its value (a setting whose name says so, a file of `config/secrets/`), and its shape
   in `SECRET_SHAPES`.
3. **The last look stops the bundle**: it says the file and the line, and never the text. When it
   finds something, a rule is missing: fix the rule, not the check.
4. **Every pattern has bounds.** Anyone who sends a request can have a long line logged. A line over
   16 KiB is removed unread, and no repetition of a pattern is open. The test that reads the longest
   line of many shapes fails for one that takes seconds.

`src/redact.test.ts` covers each rule, and properties on random texts; `src/support-bundle.script.test.ts`
runs the script itself with a secret of every kind the product handles planted in every place it reads.
Plant a new kind of secret there.
