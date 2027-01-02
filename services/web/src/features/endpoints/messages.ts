import { useCallback } from "react";
import { format, type Language, useI18n, type Values } from "../../i18n/i18n.tsx";
import { endpointsFr } from "./messages.fr.ts";

/*
 * The texts of the form of an endpoint (#587), kept with the feature; the French ones are in
 * messages.fr.ts. The rules of src/i18n apply, and messages.test.ts checks them.
 */

export const endpointsEn = {
  "endpointForm.edit": "Change the endpoint “{name}”",
  "endpointForm.fixed":
    "{kind}, {partner}. Neither changes: create another endpoint for another kind or partner.",
  "endpointForm.enabled":
    "Enabled (when off, the files that come through it wait where they are, and come in once it is on again)",
  "endpointForm.settingsHint":
    "The connectors transfer files with their own configuration (connectors.json), which names the endpoint by its name. What is saved here is what the connection test uses and, for the largest file accepted, what the API applies: change both.",
  "endpointForm.missing": "To be tested, its settings still need {settings}.",
  "endpointForm.known.host": "Name or address of the server",
  "endpointForm.known.port": "Port (empty for the usual one)",
  "endpointForm.known.user": "User name",
  "endpointForm.known.password": "Password",
  "endpointForm.known.privateKey": "Private key, with or instead of the password",
  "endpointForm.known.hostKeyFingerprint":
    "Fingerprint of the host key of the server, such as SHA256:… (ED25519)",
  "endpointForm.known.knownHostsFile":
    "Or the known hosts file of the connectors, instead of the fingerprint",
  "endpointForm.known.dir": "Folder",
  "endpointForm.known.tls": "TLS",
  "endpointForm.known.caFile": "File of a private certificate authority, on the connectors",
  "endpointForm.known.url": "Address (URL)",
  "endpointForm.known.secret": "Secret that signs the requests",
  "endpointForm.known.mailbox": "Mailbox (empty for INBOX)",
  "endpointForm.known.maxFileBytes": "Largest file accepted, in bytes (empty for the usual limit)",
  "endpointForm.choice.unset": "Not set ({value})",
  "endpointForm.choice.explicit": "Explicit",
  "endpointForm.choice.implicit": "Implicit",
  "endpointForm.choice.starttls": "STARTTLS",
  "endpointForm.choice.none": "None: in clear text",
  "endpointForm.secret.where": "Where the secret is",
  "endpointForm.secret.unset": "Not set",
  "endpointForm.secret.source.stored": "Sealed here, with the Secrets button",
  "endpointForm.secret.source.env": "A variable of the connectors",
  "endpointForm.secret.source.file": "A file of the connectors",
  "endpointForm.secret.name.stored": "Field of the sealed secret, such as password",
  "endpointForm.secret.name.env": "Name of the variable",
  "endpointForm.secret.name.file": "Path of the file",
  "endpointForm.secret.format.stored":
    "A lowercase letter, then letters, digits and dashes, 32 characters at most.",
  "endpointForm.secret.format.env": "Letters, digits, dots, dashes and underscores.",
  "endpointForm.secret.format.file": "An absolute path: it starts with a slash.",
  "endpointForm.others": "Other settings",
  "endpointForm.other.row": "Setting {number}",
  "endpointForm.other.name": "Setting",
  "endpointForm.other.type": "Type",
  "endpointForm.other.value": "Value",
  "endpointForm.other.add": "Add a setting",
  "endpointForm.other.remove": "Remove",
  "endpointForm.other.removeLabel": "Remove the setting “{name}”",
  "endpointForm.type.text": "Text",
  "endpointForm.type.number": "Number",
  "endpointForm.type.boolean": "Yes or no",
  "endpointForm.type.secret": "Secret, by its name",
  "endpointForm.type.json": "List or object (JSON)",
  "endpointForm.yes": "Yes",
  "endpointForm.no": "No",
  "endpointForm.problem.secret":
    "The setting “{name}” has the value of a secret: remove the value and give the name of the secret instead.",
  "endpointForm.problem.address":
    "The setting “{name}” is an address with a password or a user in it: take them out, and name the secret in a setting of its own.",
  "endpointForm.problem.secretName": "Give the name of the secret of the setting “{name}”.",
  "endpointForm.problem.number": "The setting “{name}” needs a number.",
  "endpointForm.problem.json": "The setting “{name}” is not valid JSON.",
  "endpointForm.problem.twice": "The setting “{name}” is given twice.",
  "endpointForm.problem.noName": "A setting has a value and no name.",
  "endpointForm.saved": "The endpoint “{name}” is saved.",
  "endpointForm.savedStoreSecret":
    "The endpoint “{name}” is saved. Its settings name a secret that is not stored yet ({fields}): store it below.",
} as const;

export type EndpointsKey = keyof typeof endpointsEn;
export type EndpointsMessages = Record<EndpointsKey, string>;

export const ENDPOINTS_MESSAGES: Record<Language, EndpointsMessages> = {
  en: endpointsEn,
  fr: endpointsFr,
};

export type EndpointsTranslate = (key: EndpointsKey, values?: Values) => string;

/** The texts of the form of an endpoint, in the language of the console. */
export function useEndpointsText(): EndpointsTranslate {
  const { language } = useI18n();
  return useCallback(
    (key, values) => format(ENDPOINTS_MESSAGES[language][key], values, language),
    [language],
  );
}
