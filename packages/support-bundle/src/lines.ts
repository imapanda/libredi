import { StringDecoder } from "node:string_decoder";

/** A line, and how many characters it had: more than it holds when it was cut. */
export interface Line {
  readonly text: string;
  readonly length: number;
}

/**
 * The lines of a stream, each cut after `longest` characters: a service can log one that never ends,
 * and the memory this takes does not depend on it.
 */
export async function* linesOf(
  input: AsyncIterable<Buffer | string>,
  longest: number,
): AsyncGenerator<Line> {
  const decoder = new StringDecoder("utf8");
  let text = "";
  let length = 0;
  const take = (piece: string) => {
    if (text.length < longest) text += piece.slice(0, longest - text.length);
    length += piece.length;
  };
  const done = (): Line => {
    const cr = length === text.length && text.endsWith("\r");
    const line = { text: cr ? text.slice(0, -1) : text, length: cr ? length - 1 : length };
    text = "";
    length = 0;
    return line;
  };
  for await (const chunk of input) {
    let rest = typeof chunk === "string" ? chunk : decoder.write(chunk);
    for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
      take(rest.slice(0, end));
      yield done();
      rest = rest.slice(end + 1);
    }
    take(rest);
  }
  take(decoder.end());
  if (length > 0) yield done();
}
