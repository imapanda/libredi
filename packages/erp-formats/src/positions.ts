/**
 * The total of a measure over the characters before an index of a text, such as their bytes in
 * UTF-8. Each answer starts from the last one, forwards or backwards, so that it costs the distance
 * between the two: a reader asks for the positions of a line several times and in no strict order,
 * and a total that started again from the beginning of the file each time would cost, for the whole
 * file, the square of its size. Only for a measure that adds up: `text` is cut between characters,
 * never inside one.
 */
export function runningTotal(
  text: string,
  measure: (part: string) => number,
): (index: number) => number {
  let at = 0;
  let total = 0;
  return (index) => {
    if (index < at - index) {
      // Nearer to the beginning than to the last answer.
      at = 0;
      total = 0;
    }
    if (index >= at) total += measure(text.slice(at, index));
    else total -= measure(text.slice(index, at));
    at = index;
    return total;
  };
}

/** How many characters (code points, as people count them) a part of a text has. */
function characters(part: string): number {
  let count = 0;
  for (const _character of part) count++;
  return count;
}

/** The character, from 1, that an index of `text` is in its line, which starts at `lineStart`. */
export function characterInLine(text: string): (lineStart: number, index: number) => number {
  const before = runningTotal(text, characters);
  let line = 0;
  let beforeLine = 0;
  return (lineStart, index) => {
    if (lineStart !== line) {
      line = lineStart;
      beforeLine = before(lineStart);
    }
    return before(index) - beforeLine + 1;
  };
}
