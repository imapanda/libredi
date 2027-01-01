/**
 * The rule on the file names of a delivery, as data: the patterns of regular expressions.
 *
 * Generated from contracts/jobs/transport-deliver.schema.json by src/generate-types.ts.
 * Do not edit: change the contract, then run `pnpm --filter @libredi/contracts generate`.
 * The tests fail when this file is out of date.
 */

export const deliveryNameRule: {
  readonly maxLength: number;
  /** What a name must match. */
  readonly pattern: string;
  /** What it must not. */
  readonly refused: readonly string[];
} = {
  "maxLength": 200,
  "pattern": "^[^ ./\\\\:*?\"<>|\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]([^/\\\\:*?\"<>|\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]*[^ ./\\\\:*?\"<>|\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff])?$",
  "refused": [
    "^\\.$",
    "^\\.\\.$",
    "^([Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|[Cc][Oo][Nn][Ii][Nn]\\$|[Cc][Oo][Nn][Oo][Uu][Tt]\\$|[Cc][Oo][Mm][1-9\\u00b9\\u00b2\\u00b3]|[Ll][Pp][Tt][1-9\\u00b9\\u00b2\\u00b3]) *(\\..*)?$"
  ]
};
