import { REFERENCE } from "./generated/reference.ts";

/*
 * What an assistant must know to draft a mapping, and cannot read anywhere through the api: how a
 * mapping is written (docs/mapping-reference.md) and the documents it gives (contracts/canonical).
 * The service is one bundled file, so the texts are in a module made from the pages of the
 * repository; reference.test.ts fails when it is not what the pages say.
 */

export type Topic = keyof typeof REFERENCE;
export const TOPICS = Object.keys(REFERENCE) as [Topic, ...Topic[]];

/** The text of a topic: Libredi's own, from the repository, never a partner's. */
export const referenceText = (topic: Topic): string => REFERENCE[topic];
