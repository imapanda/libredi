/*
 * What one file may make the engine hold and compute, whatever is in it. Each limit is far above
 * what a partner sends, and ends the reading with an error that has a code and a position, or cuts
 * what is kept without losing it from the file. limits.test.ts reads files made of one thing only in
 * a process with little memory; "Limits" in the README says what each one lets through.
 */

/**
 * The most bytes of one segment, tag and terminator included. The longest segments of the
 * directories hold a few kilobytes of free text; a longer one than this has lost its terminator,
 * or never was one. It bounds what is made of a segment when it is read: an object for each of its
 * elements and components, the text of a value.
 */
export const MAX_SEGMENT_BYTES = 0x1_0000;

/**
 * The most segments of a run outside messages that are kept together: such a run is the UNB, or
 * the few segments between two groups, and a longer one is handed out in parts.
 */
export const MAX_RUN_SEGMENTS = 1024;

/**
 * The most messages and runs of segments between messages that are read of one file. Each one has
 * arrays of its own, which take longer to make than the few bytes that it may have to read. UNZ counts
 * messages on six digits, so no interchange can have as many.
 */
export const MAX_UNITS = 1_000_000;

/**
 * The most interchanges and messages, together, that a summary keeps a record of. A record takes a
 * few hundred bytes whatever the size of the message: without a limit, the memory would depend on
 * the number of messages and not on the size of the largest.
 */
export const MAX_RECORDS = 100_000;

/** The most issues that are counted before the check of a file stops: it is not worth more time. */
export const MAX_ISSUES = 1_000_000;

/**
 * The most UCI, UCM, UCS and UCD segments that are read of a file, together. Each becomes an object
 * that is kept until the whole file is read, several times the size of the segment: the limit makes
 * the memory that of an answer to a large interchange, whatever the file. An interchange of 10,000
 * messages, each rejected for four errors, is answered with 90,000.
 */
export const MAX_RESPONSES = 100_000;

/**
 * Of a composite of a service segment, the components that are kept in a summary or an
 * acknowledgement: the sender and the recipient (S002, S003) have four at most, and the message
 * identifier (S009) seven.
 */
export const MAX_PARTS = 8;

/**
 * Of a value of a service segment, the characters that are kept in a summary or an acknowledgement:
 * the longest of them (a sender, a common access reference) has 35.
 */
export const MAX_KEPT_TEXT = 100;
