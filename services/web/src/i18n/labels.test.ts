import { describe, expect, it } from "vitest";
import { ENDPOINTS_MESSAGES } from "../features/endpoints/messages.ts";
import { LANGUAGES, type Language } from "./i18n.tsx";

/*
 * WCAG 2.5.3, Label in Name: a control with an `aria-label` says the words it shows, in that order,
 * then what it is about, so that a person who speaks to the computer can say what they read. axe
 * checks it in the browser (e2e/pages.e2e.ts) for what the page has; this, for every text.
 */

/** The label of a control, and the text it shows. */
const LABELLED = [
  ["partners.editLabel", "partners.edit"],
  ["partners.identifier.removeLabel", "partners.identifier.remove"],
  ["endpoints.testLabel", "endpoints.test"],
  ["endpoints.secretsLabel", "endpoints.secrets"],
  ["endpointSecrets.removeLabel", "endpointSecrets.remove"],
  ["flows.reviewLabel", "flows.review"],
  ["flows.disableLabel", "flows.disable"],
  ["flows.enableLabel", "flows.enable"],
  ["tokens.revokeLabel", "tokens.revoke"],
  ["tokens.rotateLabel", "tokens.rotate"],
  ["alerts.waiting.acknowledgeLabel", "alerts.waiting.acknowledge"],
  ["alerts.waiting.sendLabel", "alerts.waiting.send"],
  ["alerts.waiting.cancelLabel", "alerts.waiting.cancel"],
] as const;

describe.each(Object.keys(LANGUAGES) as Language[])("labels and what they show, %s", (language) => {
  const t = LANGUAGES[language];
  const e = ENDPOINTS_MESSAGES[language];
  const includes = (label: string, shown: string) =>
    expect(label.toLowerCase()).toContain(shown.toLowerCase());

  it.each(LABELLED)("%s has the words of %s", (label, shown) => {
    includes(t[label], t[shown]);
  });

  it("so do those of the form of an endpoint", () => {
    includes(e["endpointForm.edit"], t["partners.edit"]);
    includes(e["endpointForm.other.removeLabel"], e["endpointForm.other.remove"]);
  });
});
