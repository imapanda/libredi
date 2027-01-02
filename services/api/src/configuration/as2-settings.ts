import { z } from "zod";

/*
 * The settings of an endpoint of kind `as2` (contracts/openapi/api.yaml, As2Settings). They are
 * checked when an admin writes them: the connectors make the configuration of the AS2 gateway from
 * them, and leave out an endpoint whose settings are wrong (services/connectors/internal/as2).
 */

/**
 * An AS2 identifier (RFC 4130, section 6.2): printable ASCII, without quotes or backslashes, nor `$` and
 * `%`, which the format of the gateway's configuration gives a meaning.
 */
export const As2Id = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (id) =>
      id === id.trim() &&
      [...id].every(
        (character) => character >= " " && character <= "~" && !'"\\$%'.includes(character),
      ),
    "An AS2 identifier is 1 to 128 printable characters, without quotes, backslashes, $, % or a space at either end.",
  );

const Address = z
  .string()
  .max(2048)
  .refine((value) => {
    // Written out in full, as the connectors read it (net/url of Go): a URL a browser would repair, such
    // as https:host or one with a stray %, would be taken here and refused there.
    if (
      !/^https?:\/\/[^\s/?#@\\]+([/?][^\s#]*)?$/i.test(value) ||
      /%(?![0-9a-f]{2})/i.test(value)
    ) {
      return false;
    }
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      ["https:", "http:"].includes(url.protocol) &&
      url.username === "" &&
      url.password === "" &&
      url.hash === ""
    );
  }, "An absolute http or https URL, without credentials or a fragment.");

export const As2Settings = z
  .strictObject({
    url: Address,
    as2From: As2Id,
    as2To: As2Id,
    receipt: z.enum(["sync", "async"]).optional(),
    receiptUrl: Address.optional(),
    compress: z.boolean().optional(),
    encryption: z.enum(["aes256", "aes192", "aes128"]).optional(),
    signature: z.enum(["sha256", "sha384", "sha512"]).optional(),
    acceptUnencrypted: z.boolean().optional(),
    allowHttp: z.boolean().optional(),
    contentType: z
      .string()
      .regex(/^[A-Za-z0-9!#&^_.+-]+\/[A-Za-z0-9!#&^_.+-]+$/)
      .max(127)
      .optional(),
  })
  .refine((settings) => settings.as2From !== settings.as2To, {
    path: ["as2To"],
    message: "Our identifier and the partner's must differ.",
  })
  .refine(
    (settings) =>
      settings.allowHttp === true ||
      [settings.url, settings.receiptUrl ?? "https:"].every((url) => /^https:/i.test(url)),
    { path: ["url"], message: "An https URL (http needs allowHttp)." },
  );

/** The name of an endpoint that a delivery can name (contracts/jobs/transport-deliver). */
const DELIVERABLE_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * Why an `as2` endpoint cannot be written, in plain language, or undefined: it belongs to a partner,
 * has a name that deliveries can give, and settings the gateway can use.
 */
export function as2EndpointProblem(endpoint: {
  readonly name: string;
  readonly partnerId: string | null;
  readonly settings: Readonly<Record<string, unknown>>;
}): string | undefined {
  if (endpoint.partnerId === null) {
    return "An AS2 endpoint belongs to a partner: the files it receives are that partner's.";
  }
  if (!DELIVERABLE_NAME.test(endpoint.name)) {
    return "The name of an AS2 endpoint is lower-case letters, digits, dots, underscores or hyphens, 63 at most, and starts with a letter or a digit.";
  }
  const checked = As2Settings.safeParse(endpoint.settings);
  if (checked.success) return undefined;
  const issue = checked.error.issues[0];
  return `The settings of an AS2 endpoint: ${["settings", ...(issue?.path ?? [])].join(".")}: ${issue?.message ?? "not valid"}`;
}
