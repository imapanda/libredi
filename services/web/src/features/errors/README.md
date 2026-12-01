# Error panel

The problems of a message in plain language, on its detail page in the console
([#123](https://github.com/imapanda/libredi/issues/123)): for each, what is wrong, where (a link to
its segment in the table of the file, whose row is marked), what was expected and what was found,
and what to do about it, in English and in French.

| File | What it does |
| --- | --- |
| `check.ts`, `check-in-place.ts`, `check.worker.ts` | The file checked by the validator of `@libredi/edifact`, the code of the gateway, in a Web Worker stopped after 10 seconds; the row of the table that holds the byte at fault |
| `catalogue.ts`, `catalogue.fr.ts` | What each code means and what to do: in English the catalogue of [`docs/validation-errors.md`](../../../../../docs/validation-errors.md), in French its translation; the same for the codes of a mapping that fails (`@libredi/mapping`, returned by the translator) |
| `ErrorPanel.tsx` | The panel, loaded with the catalogue when a file is shown |
| `rows.tsx` | What the table of the file needs: the id of a row and the mark of a row with a problem |
| `messages.ts`, `messages.fr.ts` | The texts of the panel |

Limits, until the API keeps the results of processing:

- **What the browser can check.** The registries of the directories are derived data that the
  console does not ship, so the panel checks what needs none: the file can be read, its character
  set, and its envelopes (UNB, UNG, UNH and the segments that close them, with their counts and
  references). The structure and the values of each message need the registry; the panel says so.
- **Mapping problems** are shown when given to the panel (`mappingErrors`), in the shape the
  translator returns them. The API does not yet record them for a message, so the page has none to
  give.
