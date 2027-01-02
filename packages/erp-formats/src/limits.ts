/*
 * The most that a reader takes of one thing, whatever the size of the file: a file comes from
 * outside, and the service that reads it reads others at the same time. Records and documents are
 * counted in records.ts.
 */

/** Characters of one value, counted as it is read: no field of a business document comes near. */
export const MAX_TEXT = 1024 * 1024;

/**
 * XML: characters of a text, a comment or a tag, those that the format leaves out included. An
 * attachment in an element that nobody reads may be as long.
 */
export const MAX_XML_TEXT = 4 * MAX_TEXT;

/** JSON: names of one object, those that the format leaves out included. */
export const MAX_NAMES = 10_000;
