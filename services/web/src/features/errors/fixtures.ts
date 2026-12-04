// Fictitious interchanges for the tests: invented parties and references.
export const VALID =
  "UNA:+.? 'UNB+UNOC:3+SENDER:14+RECEIVER:14+301015:0830+IC1'UNH+1+ORDERS:D:96A:UN'BGM+220+PO1+9'UNT+3+1'UNZ+1+IC1'";
export const WRONG_COUNT = VALID.replace("UNT+3+1'", "UNT+4+1'");
