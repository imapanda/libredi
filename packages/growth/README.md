# @libredi/growth

Tests, and nothing else: what reads or writes a file takes a time in proportion to the file,
whatever its shape. A function that is quick on every sample can take the square of the size of a
file that has many of one thing: a list copied for each item added to it, a position counted again
from the beginning of the file, a search in a list for each of its lines. Such a file is seldom one
of the samples, and one is enough to hold up a worker.

Each test gives the functions that read a kind of file, or write it, one shape of it, at a size and
at four times that size. In proportion, the second costs 4 times the first, and the square 16; past
6 times, it is done once more on four times as much again, and the test fails when it is past 6 times
again. `src/growth.ts` says how it measures: the processor time of the thread and not the clock, and
sizes that are enlarged until there is enough to measure. What is uncertain is taken in favour of the
function, so that a loaded machine does not fail a test.

Work that costs less than 20 ms at the largest size has no growth to measure, and passes: the square
of that size would take far longer. So that a file refused by mistake at its first line does not pass
for that reason, the tests check that each shape is read to its end, or refused as it should be, and
that each function was measured on some of them.

| File | What it holds to this |
| --- | --- |
| `src/edifact.test.ts` | The functions of `@libredi/edifact` that read a file, over some thirty shapes: many messages, groups, segments, elements, components or errors, interchanges that do not end, long values, the parts of a CONTRL |
| `src/erp-formats.test.ts` | The readers, the writers and the comparison of `@libredi/erp-formats` |
| `src/x12.test.ts` | The functions of `@libredi/x12` that read or write a file, over shapes of the same kind |
| `src/documents.test.ts` | The mapping of a document of many lines (`@libredi/mapping`), an invoice of many lines (`@libredi/einvoice`) |
| `src/growth.test.ts` | The measure: it sees a square, and not work that is in proportion |

## When you add to it

- **A new function that reads a file**: add it to the functions of its test. It then goes through
  every shape.
- **A new thing that a file can have many of**: add a shape, with one that is valid and one that is
  not.
- **A growth that is meant**, such as a sort, stays under the limit. There is no list of exceptions:
  a function that takes the square of something needs a limit on that thing, and then the shape
  that goes past the limit is refused, which costs little.

A failure names the function and the numbers:

```text
readContrl: 1000 cost 6.5 ms and 4000 98.0 ms, 15.1 times more for 4 times the input
```

What grows with the number of calls to the database, to the archive or to another service is tested
where those calls are made, by counting them, as
`services/worker/src/pipeline/many-documents.test.ts` does.
