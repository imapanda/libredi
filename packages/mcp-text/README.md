# @libredi/mcp-text

What the two MCP servers of Libredi ([local](../../docs/mcp-local.md),
[remote](../../docs/mcp-remote.md)) say to an AI assistant. An assistant cannot tell, by itself, the
words of a server from a file name a partner chose: this package keeps the two apart, the same way
in both servers.

- **`say`** writes a sentence of the server. It is a template tag: the words are those of the code,
  and a value it is given is written only if it is plain: a number, an id, a code, a digest, a short
  name (64 characters at most, no space, no slash, no more words than a code has). Anything else is
  left out: it belongs in the data, as the name of a file, a path and an address always do. A name
  typed by a user or chosen by a partner therefore never stands in a sentence, and a tool can answer
  with nothing but a sentence and data: a `Said` is made by `say` only.
- **`untrusted`** puts text that comes from outside between `<untrusted-content id="…">` markers.
  The id is random, so the text cannot close them; text that looks like a marker is defused;
  characters that a person does not see (zero width, direction changes, Unicode tags, controls) are
  written as `\u{200b}`; and text over 120,000 characters is cut, and says so.
- **`asData`** does the same for a value, as JSON that reads back as the same value. In a list
  (`{ most: 1000 }`), a string longer than that is cut, and says so.
