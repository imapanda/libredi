import { partiesProblem } from "@libredi/edifact";
import { EInvoiceFormatError, loadEInvoiceFormat } from "@libredi/einvoice";
import { canonicalJson, documentSha256 } from "@libredi/mapping/digest";
import { type Overrides, validateOverrides } from "@libredi/registry";
import { endpointMaxFileBytes } from "../messages/partner-limits.ts";
import type { KnownEndpoint, KnownPartner } from "../messages/ports.ts";
import { as2EndpointProblem } from "./as2-settings.ts";
import { MappingChecker } from "./document-checker.ts";
import {
  type FixtureResult,
  type FixtureRunner,
  lowConfidenceFields,
  PooledFixtureRunner,
  withFixtureChecks,
} from "./mappings.ts";
import {
  contrlEndpointOf,
  DEFAULT_ENVIRONMENTS,
  type Endpoint,
  type EndpointKind,
  type Environment,
  type Flow,
  type FlowMapping,
  flowKey,
  type InterchangeNumbering,
  type ListedMapping,
  type MappingVersion,
  type MappingVersionInfo,
  type Partner,
  type PartnerIdentifier,
  type RoutedMessage,
} from "./model.ts";
import type { ListQuery } from "./pages.ts";
import {
  type ConfigurationRepository,
  InMemoryConfigurationRepository,
  type NewNumbering,
  NumberingGoesBack,
  NumberingTooLong,
  NumberingUnchosen,
} from "./repository.ts";

/** A configuration request the service refuses, with the HTTP status that says why. */
export class ConfigurationError extends Error {
  override readonly name = "ConfigurationError";
  readonly statusCode: number;
  /** The message is written for the caller, a 503 included: the problem shows it (problem.ts). */
  readonly expose = true;
  /** For programs, when they tell this refusal from the others of its status. */
  readonly problemCode: string | undefined;
  constructor(statusCode: 400 | 404 | 409 | 501 | 503, message: string, problemCode?: string) {
    super(message);
    this.statusCode = statusCode;
    this.problemCode = problemCode;
  }
}

/**
 * Refuses a change made from an older state than the one there is (#687): the caller says when what
 * it read was last changed, and another change came since.
 */
function unchangedSince(what: string, now: { readonly updatedAt: Date }, expected?: Date): void {
  if (expected === undefined || expected.getTime() === now.updatedAt.getTime()) return;
  throw new ConfigurationError(
    409,
    `The ${what} was changed at ${now.updatedAt.toISOString()}, after you read it: read it again, then make your change.`,
    "CHANGED_SINCE_READ",
  );
}

export interface MappingCheck {
  readonly mappingId: string;
  readonly name: string;
  readonly version: number;
  readonly fixtures: readonly FixtureResult[];
  readonly lowConfidence: readonly string[];
}

/** A version whose fixtures ran, with the SHA-256 of the document they ran on. */
interface CheckedVersion {
  readonly check: MappingCheck;
  readonly sha256: string;
}

export interface PromotionReport {
  readonly passed: boolean;
  /**
   * The SHA-256 of all that the promotion would put in production and of what it would replace: a
   * promotion names the one of the report that a person read, and is refused when it is another.
   */
  readonly digest: string;
  readonly mappings: readonly MappingCheck[];
  /** What stops the promotion, besides the mappings. */
  readonly problems: readonly string[];
  /** What does not stop it, and keeps the files of the flow out of production until it changes. */
  readonly warnings: readonly string[];
}

/** The code of a promotion refused because it is not the one reviewed (409). */
export const PROMOTION_CHANGED = "PROMOTION_CHANGED";

/** What a promotion did in production. */
export interface Promotion {
  /** The flow as production has it. */
  readonly flow: Flow;
  readonly report: PromotionReport;
  /** The partner copied there with the flow, when production did not have it. */
  readonly partner: Partner | undefined;
  /** Whether the flow took the place of the one that handled the same message. */
  readonly replaced: boolean;
  /** The endpoints of production that it gave to the partner: nobody had used them yet. */
  readonly endpoints: readonly Endpoint[];
}

/** A promotion that fails its gate: nothing was changed. */
export class PromotionRefused extends Error {
  override readonly name = "PromotionRefused";
  readonly report: PromotionReport;
  constructor(report: PromotionReport) {
    super("The flow cannot be promoted: see the report.");
    this.report = report;
  }
}

/** The same whatever the environment of the other endpoint: an admin of one does not learn of the other. */
const AS2_PAIR_TAKEN =
  "Another endpoint in use has the same two AS2 identifiers: a message would be taken by either. Use an identifier of ours of its own for each environment.";

/** The two identifiers, whichever is ours: an endpoint receives from the one and to the other too. */
const as2Pair = (settings: Readonly<Record<string, unknown>>) =>
  JSON.stringify([settings["as2From"], settings["as2To"]].sort());
const samePair = (...of: Readonly<Record<string, unknown>>[]) =>
  new Set(of.map(as2Pair)).size === 1;

/** An identifier of a partner, as it is read: `gln 14:9520000000011`. */
const identifierText = ({ scheme, qualifier, value }: PartnerIdentifier): string =>
  `${scheme} ${qualifier === "" ? "" : `${qualifier}:`}${value}`;

/** Another enabled outbound flow that takes the files of the same endpoint. */
const sameSource = (flow: Flow, flows: readonly Flow[]): Flow | undefined =>
  flows.find(
    (other) =>
      other.id !== flow.id &&
      other.enabled &&
      other.direction === "outbound" &&
      other.sourceEndpointId === flow.sourceEndpointId,
  );

/**
 * The flow that would take the files of `flow` once it is stopped: another that shares its endpoint,
 * when `flow` is the one that runs them all, the first (the intake gives them to one, #679). None
 * when nothing comes through the endpoint.
 */
const successor = (flow: Flow, source: Endpoint | null | undefined, flows: readonly Flow[]) => {
  if (!source?.enabled || !flow.enabled || flow.direction !== "outbound") return undefined;
  const sharing = flows.filter((other) => sameSource(flow, [other]) !== undefined);
  return sharing.some((other) => Number(other.id) < Number(flow.id)) ? undefined : sharing[0];
};

/** Whether a flow exchanges the files of its partner through an endpoint of another one. */
const ofAnother = (flow: Flow, endpoint: Endpoint): boolean =>
  endpoint.partnerId !== null && endpoint.partnerId !== flow.partnerId;

const notFound = (what: string) => new ConfigurationError(404, `There is no ${what} with this id.`);

/**
 * The last word of a setting's name that says it holds a secret: `password`, `privateKey`,
 * `apiKey`, `bearerToken`, `Authorization` (a header)… The name is split on camelCase, `_`, `-` and
 * spaces. A boolean such as `requirePassword` holds none, and `tokenUrl` or `passwordFile` end with
 * another word.
 */
const SECRET_WORDS = new Set([
  "password",
  "passwords",
  "passwd",
  "pwd",
  "pass",
  "passphrase",
  "secret",
  "secrets",
  "token",
  "tokens",
  "credential",
  "credentials",
  "authorization",
  "key",
  "apikey",
  "apikeys",
  "privatekey",
  "bearer",
  "hmac",
  "pw",
  "auth",
]);
/** What may follow the name of a secret and says how it is written: `privateKeyPem`. */
const FORMATS = new Set(["pem", "base64", "hex", "value", "text"]);
/** Names ending with `key` that name no secret. */
const PUBLIC_KEYS = new Set(["publickey", "hostkey"]);
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Refuses a test indicator in the envelope of a flow (`settings.envelope.test`, #604): the
 * environment of a message says whether what it sends is a test (UNB 0035), and the worker reads
 * nothing else. Kept in the settings, it would say what does not happen.
 */
function checkEnvelope(settings: Readonly<Record<string, unknown>> | undefined): void {
  const envelope = settings?.["envelope"];
  if (isObject(envelope) && "test" in envelope) {
    throw new ConfigurationError(
      400,
      "settings.envelope.test is not a setting of a flow: every interchange of a test environment is marked as a test (UNB 0035), and none of production is. Remove it.",
    );
  }
}

/**
 * Refuses a `fileNames` the worker does not know (#608): it would name the files as if the setting
 * were absent, and a typing mistake would show only once two files meet (`CONFLICT`).
 */
function checkFileNames(
  direction: Flow["direction"],
  settings: Readonly<Record<string, unknown>> | undefined,
): void {
  const check = (at: string, value: unknown, allowed: readonly string[], otherwise: string) => {
    if (value === undefined || allowed.includes(value as string)) return;
    throw new ConfigurationError(400, `${at} is ${allowed.join(" or ")}, or absent: ${otherwise}.`);
  };
  check(
    "settings.fileNames",
    settings?.["fileNames"],
    direction === "inbound" ? ["per-message", "as-configured"] : ["per-message"],
    direction === "inbound" ? "per-message" : "the interchanges are named by their reference",
  );
  const acknowledgements = settings?.["acknowledgements"];
  if (!isObject(acknowledgements)) return;
  check(
    "settings.acknowledgements.fileNames",
    acknowledgements["fileNames"],
    ["per-message"],
    "the CONTRLs are named by their reference",
  );
}

/**
 * Refuses lenient validation (#704): nothing ever read it, and a flow that says it is lenient fails
 * the files a person expects it to take. What a partner may bend is said rule by rule.
 */
function checkValidation(validation: Flow["validation"] | undefined): void {
  if (validation !== "lenient") return;
  throw new ConfigurationError(
    400,
    "A flow is validated strictly: lenient was never applied, and is no longer taken. Send strict, or leave validation out. Say what the partner may bend, rule by rule, in settings.overrides (contracts/overrides).",
  );
}

/** Refuses an `acceptTests` that is not a boolean: the worker would read it as false (#848). */
function checkAcceptTests(settings: Readonly<Record<string, unknown>> | undefined): void {
  const value = settings?.["acceptTests"];
  if (value === undefined || typeof value === "boolean") return;
  throw new ConfigurationError(
    400,
    "settings.acceptTests is true or false: whether production takes what the partner marks as a test (UNB 0035), the interchanges of an inbound flow or the CONTRLs for what an outbound one sent.",
  );
}

/** Most documents of overrides of a flow: a partner's, and one of the flow, with room to split. */
const MOST_OVERRIDES = 8;

/**
 * Refuses partner overrides the worker could not use (`settings.overrides`, #711): each is a
 * document of contracts/overrides, for the directory of the flow's messages, or it would change
 * nothing. What it names in the directory is checked by the worker, which has the directories.
 */
function checkOverrides(flow: {
  readonly messageVersion: string;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
}): void {
  const overrides = flow.settings?.["overrides"];
  if (overrides === undefined) return;
  const refuse = (text: string) => new ConfigurationError(400, `settings.overrides${text}`);
  if (!Array.isArray(overrides) || overrides.length > MOST_OVERRIDES) {
    throw refuse(` is a list of at most ${MOST_OVERRIDES} documents (contracts/overrides).`);
  }
  const message = flow.settings?.["message"];
  const expected = isObject(message) && message["agency"] !== undefined ? message["agency"] : "UN";
  for (const [i, document] of overrides.entries()) {
    const [first] = validateOverrides(document);
    if (first !== undefined) throw refuse(`[${i}]${first.path}: ${first.message}.`);
    const { agency, version, release } = (document as Overrides).directory;
    if (agency !== expected || `${version}${release}` !== flow.messageVersion.replace(".", "")) {
      throw refuse(
        `[${i}]/directory: the document is for ${version}.${release} (${agency}), and the flow's messages are of ${flow.messageVersion} (${expected}): it would change nothing.`,
      );
    }
  }
}

/** The settings of a flow without the test indicator that an earlier version let in. */
function withoutTestIndicator(
  settings: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const envelope = settings["envelope"];
  if (!isObject(envelope) || !("test" in envelope)) return settings;
  const { test: _dropped, ...rest } = envelope;
  return { ...settings, envelope: rest };
}

/** Deeper settings are refused: no endpoint needs them, and a check must not exhaust the stack. */
const SETTINGS_DEPTH = 16;
const SECRET_SOURCES = ["env", "file", "stored"] as const;

const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/** Whether a setting's name says it holds a secret. */
export function namesASecret(name: string): boolean {
  const all = words(name);
  while (all.length > 1 && FORMATS.has(all.at(-1) ?? "")) all.pop();
  return SECRET_WORDS.has(all.at(-1) ?? "") && !PUBLIC_KEYS.has(all.slice(-2).join(""));
}

/** Whether a value is a reference to a secret: exactly one of env, file or stored, a name. */
export function isSecretReference(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length === 1 &&
    SECRET_SOURCES.some((source) => source === entries[0]?.[0]) &&
    typeof entries[0]?.[1] === "string" &&
    entries[0][1].length > 0
  );
}

/**
 * The settings that name a secret by a variable or a file of the connectors (`env`, `file`, in any
 * case: the connectors read them so). Neither is a property of the endpoint, as the secret a person
 * stored for it is (`stored`): which one an endpoint reads, and where it then goes, is a person's
 * choice (ADR 8).
 */
export function secretsOfTheConnectors(settings: unknown): string[] {
  const walk = (value: unknown, at: string, depth: number): string[] => {
    if (value === null || typeof value !== "object" || depth > SETTINGS_DEPTH) return [];
    return Object.entries(value).flatMap(([name, inner]) =>
      !Array.isArray(value) && /^(?:env|file)$/i.test(name)
        ? [at === "" ? name : at]
        : walk(inner, at === "" ? name : `${at}.${name}`, depth + 1),
    );
  };
  return walk(settings, "", 0);
}

/**
 * Whether a text is an address with a password in it, such as `sftp://edi:secret@example.com`, or a
 * web address with a user, which is often a token.
 */
function holdsCredentials(text: string): boolean {
  // As a URL is read: `https:user:password@host` is one too.
  if (!/^\s*[a-z][a-z0-9+.-]*:/i.test(text) || !URL.canParse(text)) return false;
  const url = new URL(text);
  return url.password !== "" || (/^https?:$/.test(url.protocol) && url.username !== "");
}

/** What `auth: { ... }` may say in clear: who logs in, and how. */
const LOGIN = new Set(["type", "scheme", "method", "mechanism", "user", "username", "realm"]);

/** Whether a setting opens the settings of a login, `auth: { ... }`. */
export const opensALogin = (name: string, value: unknown): value is Record<string, unknown> =>
  words(name).at(-1) === "auth" &&
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !isSecretReference(value);

/** Whether a login may say this part of it in clear. */
export const saysWhoLogsIn = (part: string): boolean => LOGIN.has(part.toLowerCase());

const holdsSecret = (path: string) =>
  new ConfigurationError(
    400,
    `The setting "${path}" holds a secret: name it by reference, {"stored": "<field>"} (set with PUT .../secrets/<field>), {"env": "NAME"} or {"file": "/run/secrets/name"}, never its value.`,
  );

/**
 * Refuses settings that hold a secret's value: the settings are answered to every reader of the
 * endpoint, a viewer included, so a secret is named by reference only (`{"stored": "password"}`,
 * `{"env": …}` or `{"file": …}`), at any depth, in objects and arrays. A setting named like a
 * secret may also be null or a boolean (`requirePassword: true`). An address must not hold a
 * password. The message names the setting, never its value.
 */
export function checkSettings(settings: Readonly<Record<string, unknown>>): void {
  const walk = (value: unknown, at: string, depth: number): void => {
    if (depth > SETTINGS_DEPTH) {
      throw new ConfigurationError(400, `The settings nest deeper than ${SETTINGS_DEPTH} levels.`);
    }
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) walk(item, `${at}[${index}]`, depth + 1);
      return;
    }
    if (typeof value === "string" && holdsCredentials(value)) {
      throw new ConfigurationError(
        400,
        `The setting "${at}" is an address that holds credentials: take them out, and name the secret by reference in a setting of its own.`,
      );
    }
    if (typeof value !== "object" || value === null || isSecretReference(value)) return;
    for (const [name, inner] of Object.entries(value)) {
      const path = at === "" ? name : `${at}.${name}`;
      const plain = inner === null || typeof inner === "boolean" || isSecretReference(inner);
      // `auth` may also open the settings of a login, which says who and how; the rest is secret.
      if (opensALogin(name, inner)) {
        const login = Object.entries(inner).filter(([part]) => saysWhoLogsIn(part));
        walk(Object.fromEntries(login), path, depth + 1);
        for (const [part, value] of Object.entries(inner)) {
          if (saysWhoLogsIn(part) || value === null || typeof value === "boolean") continue;
          if (!isSecretReference(value)) throw holdsSecret(`${path}.${part}`);
        }
        continue;
      }
      if (namesASecret(name) && !plain) throw holdsSecret(path);
      walk(inner, path, depth + 1);
    }
  };
  walk(settings, "", 0);
}

export interface NewFlowInput {
  readonly partnerId: string;
  readonly name: string;
  readonly direction: Flow["direction"];
  readonly syntax?: Flow["syntax"] | undefined;
  readonly messageType: string;
  readonly messageVersion: string;
  readonly associationCode?: string | undefined;
  readonly sourceEndpointId?: string | null | undefined;
  readonly destinationEndpointId?: string | null | undefined;
  readonly validation?: Flow["validation"] | undefined;
  readonly acknowledgement?: Flow["acknowledgement"] | undefined;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
  readonly enabled?: boolean | undefined;
  readonly mappings: readonly FlowMapping[];
}

type UpdatableFlowField =
  | "name"
  | "sourceEndpointId"
  | "destinationEndpointId"
  | "validation"
  | "acknowledgement"
  | "settings"
  | "enabled"
  | "mappings";
export type FlowUpdateInput = { readonly [K in UpdatableFlowField]?: NewFlowInput[K] | undefined };

/** `base` with the values of `patch` that are not undefined: an update keeps what it does not name. */
function merge<T extends object>(
  base: T,
  patch: { readonly [K in keyof T]?: T[K] | undefined },
): T {
  const changes = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  );
  return { ...base, ...changes } as T;
}

/**
 * Whether an interchange could name both identifiers as its sender: the worker takes a sender (UNB,
 * identification and qualifier) for a partner's when the value is the same and the identifier's
 * qualifier is empty or the same, whatever its scheme. Two partners of an environment never share
 * such an identifier, or a file of one could pass for the other's.
 */
export function sameSender(a: PartnerIdentifier, b: PartnerIdentifier): boolean {
  return (
    a.value === b.value && (a.qualifier === b.qualifier || a.qualifier === "" || b.qualifier === "")
  );
}

/** Why a partner cannot be copied to production: one of its identifiers names another one there. */
function clashingIdentifier(partner: Partner, others: readonly Partner[]): string | undefined {
  for (const identifier of partner.identifiers) {
    const owner = others.find((other) =>
      other.identifiers.some((candidate) => sameSender(candidate, identifier)),
    );
    if (owner !== undefined) {
      return `The identifier ${identifier.scheme} ${identifier.qualifier} ${identifier.value} of partner "${partner.name}" already names partner "${owner.name}" in production.`;
    }
  }
  return undefined;
}

type Settings = Readonly<Record<string, unknown>>;

/**
 * The workers of the services that are given none, as in the tests: the same for all of them, since
 * each starts a process. They start with the first mapping, stop after a while without one, and
 * keep nothing alive.
 */
const SHARED = { fixtures: new PooledFixtureRunner(), checker: new MappingChecker() };

/**
 * Partners, endpoints, mappings and flows. Configuration is made in a test environment and
 * reaches production by promotion only, through the fixtures of its mappings
 * (docs/architecture.md): flows cannot be created or changed in production directly.
 */
export class ConfigurationService {
  readonly #repository: ConfigurationRepository;
  readonly #fixtures: FixtureRunner;
  readonly #checker: MappingChecker;
  /** Its own workers, to stop with it. */
  readonly #given: readonly ({ close?(): Promise<void> } | undefined)[];
  readonly #environments: readonly Environment[];
  readonly #now: () => Date;

  constructor(
    options: {
      repository?: ConfigurationRepository;
      fixtures?: FixtureRunner;
      checker?: MappingChecker;
      environments?: readonly Environment[];
      now?: () => Date;
    } = {},
  ) {
    this.#repository = options.repository ?? new InMemoryConfigurationRepository();
    this.#given = [options.fixtures, options.checker];
    this.#fixtures = options.fixtures ?? SHARED.fixtures;
    this.#checker = options.checker ?? SHARED.checker;
    this.#environments = options.environments ?? DEFAULT_ENVIRONMENTS;
    this.#now = options.now ?? (() => new Date());
  }

  /** The partner of an endpoint (null for the ERP), for the intake; undefined when unknown. */
  async endpoint(environment: string, idOrName: string): Promise<KnownEndpoint | undefined> {
    const known = this.#environments.find((candidate) => candidate.key === environment);
    if (known === undefined) return undefined;
    // By id first; else by name, which is unique in an environment, as the connectors name it.
    const endpoint = await this.#repository.findEndpoint(known.key, idOrName);
    return endpoint === undefined
      ? undefined
      : {
          id: endpoint.id,
          partnerId: endpoint.partnerId,
          kind: endpoint.kind,
          enabled: endpoint.enabled,
          maxFileBytes: endpointMaxFileBytes(endpoint.settings),
        };
  }

  /**
   * A partner of an environment, for the intake, which refuses a file of another one (#480) and of
   * one that is not active; undefined when there is none.
   */
  async partner(environment: string, id: string): Promise<KnownPartner | undefined> {
    if (!this.#environments.some((candidate) => candidate.key === environment)) return undefined;
    const partner = await this.#repository.getPartner(environment, id);
    return partner === undefined ? undefined : { active: partner.active };
  }

  /** Stops the workers that check mappings and run fixtures; the app calls it when it closes. */
  async close(): Promise<void> {
    await Promise.all(this.#given.map((workers) => workers?.close?.()));
  }

  /** The value of a mapping file in YAML, to add as a version. */
  readMappingFile(yaml: string): Promise<unknown> {
    return this.#checker.readYaml(yaml);
  }

  environments(): readonly Environment[] {
    return this.#environments;
  }

  environment(key: string): Environment {
    const found = this.#environments.find((environment) => environment.key === key);
    if (found === undefined) throw new ConfigurationError(404, `There is no environment "${key}".`);
    return found;
  }

  // Partners

  /** The partners of one environment: those of another are never seen from it. */
  listPartners(environment: string, query?: ListQuery): Promise<Partner[]> {
    return this.#repository.listPartners(this.environment(environment).key, query);
  }

  async getPartner(environment: string, id: string): Promise<Partner> {
    const partner = await this.#repository.getPartner(this.environment(environment).key, id);
    if (partner === undefined) throw notFound("partner");
    return partner;
  }

  async createPartner(
    environment: string,
    input: { name: string; identifiers?: readonly PartnerIdentifier[] | undefined },
  ) {
    const key = this.environment(environment).key;
    return this.#repository.transaction(async () => {
      // Before the checks: another registration of the environment waits until this one is done.
      await this.#repository.lockPartners(key);
      const identifiers = input.identifiers ?? [];
      await this.#checkPartnerName(key, input.name, undefined);
      await this.#checkIdentifiers(key, identifiers, undefined);
      const now = this.#now();
      const partner: Partner = {
        id: await this.#repository.nextId(),
        environment: key,
        name: input.name,
        active: true,
        identifiers,
        createdAt: now,
        updatedAt: now,
      };
      await this.#repository.savePartner(partner);
      return partner;
    });
  }

  async updatePartner(
    environment: string,
    id: string,
    input: {
      name?: string | undefined;
      active?: boolean | undefined;
      identifiers?: readonly PartnerIdentifier[] | undefined;
    },
    expectedUpdatedAt?: Date,
  ) {
    const key = this.environment(environment).key;
    return this.#repository.transaction(async () => {
      await this.#repository.lockPartners(key);
      const partner = await this.#repository.getPartner(key, id);
      if (partner === undefined) throw notFound("partner");
      unchangedSince("partner", partner, expectedUpdatedAt);
      if (input.name !== undefined) await this.#checkPartnerName(key, input.name, id);
      if (input.identifiers !== undefined) {
        await this.#checkIdentifiers(key, input.identifiers, id);
      }
      const updated = merge(partner, { ...input, updatedAt: this.#now() });
      await this.#repository.savePartner(updated);
      return updated;
    });
  }

  /** How the interchanges to a partner are numbered: the worker's, CONTRLs included. */
  async numbering(environment: string, id: string): Promise<InterchangeNumbering> {
    const partner = await this.#repository.getPartner(this.environment(environment).key, id);
    if (partner === undefined) throw notFound("partner");
    return this.#repository.getNumbering(partner.id);
  }

  async setNumbering(
    environment: string,
    id: string,
    input: NewNumbering,
  ): Promise<{ partner: Partner; numbering: InterchangeNumbering }> {
    const partner = await this.#repository.getPartner(this.environment(environment).key, id);
    if (partner === undefined) throw notFound("partner");
    if (input.prefix.length + input.width > 14) {
      throw new ConfigurationError(
        400,
        "A reference is at most 14 characters, its prefix included.",
      );
    }
    try {
      return { partner, numbering: await this.#repository.setNumbering(partner.id, input) };
    } catch (error) {
      if (error instanceof NumberingUnchosen) {
        throw new ConfigurationError(
          400,
          "Give the next number: nobody set the numbers of this partner yet. 1 is right when no other EDI provider sent it interchanges.",
        );
      }
      const next = async () => (await this.#repository.getNumbering(partner.id)).next;
      if (error instanceof NumberingGoesBack) {
        throw new ConfigurationError(
          409,
          `The next interchange to this partner is number ${await next()}: numbers were given before it, and only go forward.`,
        );
      }
      if (error instanceof NumberingTooLong) {
        throw new ConfigurationError(
          400,
          `The number ${input.next ?? (await next())} does not fit: give it more digits, or a shorter prefix (14 characters in all).`,
        );
      }
      throw error;
    }
  }

  /** A name is unique in an environment: promotion finds production's partner by it. */
  async #checkPartnerName(environment: string, name: string, id: string | undefined) {
    const [same] = (await this.#repository.listPartners(environment, { name })).filter(
      (partner) => partner.id !== id,
    );
    if (same !== undefined) {
      throw new ConfigurationError(409, `A partner of ${environment} is already named "${name}".`);
    }
  }

  /**
   * One identifier names one partner of an environment, so that an interchange finds its partner
   * unambiguously. The same identifier may name a partner in test and one in production.
   */
  async #checkIdentifiers(
    environment: string,
    identifiers: readonly PartnerIdentifier[],
    partnerId: string | undefined,
  ) {
    const key = (identifier: PartnerIdentifier) =>
      JSON.stringify([identifier.scheme, identifier.qualifier, identifier.value]);
    const wanted = identifiers.map(key);
    if (new Set(wanted).size !== wanted.length) {
      throw new ConfigurationError(400, "The same identifier is given twice.");
    }
    const values = identifiers.map(({ value }) => value);
    for (const other of await this.#repository.partnersIdentifiedBy(environment, values)) {
      if (other.id === partnerId) continue;
      const taken = other.identifiers.find((identifier) =>
        identifiers.some((mine) => sameSender(identifier, mine)),
      );
      if (taken !== undefined) {
        throw new ConfigurationError(
          409,
          `The identifier ${taken.scheme} ${taken.qualifier} ${taken.value} already names partner ${other.id} (${other.name}).`,
        );
      }
    }
  }

  // Endpoints

  listEndpoints(environment: string, query?: ListQuery): Promise<Endpoint[]> {
    return this.#repository.listEndpoints(this.environment(environment).key, query);
  }

  async createEndpoint(
    environment: string,
    input: {
      partnerId?: string | null | undefined;
      name: string;
      kind: EndpointKind;
      settings?: Readonly<Record<string, unknown>> | undefined;
      enabled?: boolean | undefined;
    },
  ) {
    const key = this.environment(environment).key;
    checkSettings(input.settings ?? {});
    return this.#repository.transaction(async () => {
      const partnerId = input.partnerId ?? null;
      if (partnerId !== null && (await this.#repository.getPartner(key, partnerId)) === undefined) {
        throw new ConfigurationError(400, `There is no partner ${partnerId} in ${key}.`);
      }
      await this.#checkEndpointName(key, input.name, undefined);
      await this.#checkAs2Endpoint({
        id: undefined,
        environment,
        kind: input.kind,
        name: input.name,
        partnerId,
        settings: input.settings ?? {},
        enabled: input.enabled ?? true,
      });
      const now = this.#now();
      const endpoint: Endpoint = {
        id: await this.#repository.nextId(),
        environment: key,
        partnerId,
        name: input.name,
        kind: input.kind,
        settings: input.settings ?? {},
        enabled: input.enabled ?? true,
        createdAt: now,
        updatedAt: now,
      };
      await this.#repository.saveEndpoint(endpoint);
      return endpoint;
    });
  }

  /** One endpoint of an environment; 404 when there is none. */
  async getEndpoint(environment: string, id: string): Promise<Endpoint> {
    const endpoint = await this.#repository.getEndpoint(this.environment(environment).key, id);
    if (endpoint === undefined) throw notFound("endpoint");
    return endpoint;
  }

  async updateEndpoint(
    environment: string,
    id: string,
    input: {
      name?: string | undefined;
      partnerId?: string | null | undefined;
      settings?: Readonly<Record<string, unknown>> | undefined;
      enabled?: boolean | undefined;
    },
    expectedUpdatedAt?: Date,
    /** The settings to save, of those given and those saved: for a caller that reads them masked. */
    meant: (given: Settings, saved: Settings) => Settings = (given) => given,
  ) {
    const key = this.environment(environment).key;
    // Asked before the endpoint is held: it may read every message.
    const used = input.partnerId !== undefined && (await this.#repository.endpointUsed(id));
    return this.#repository.transaction(async () => {
      await this.#repository.lockEndpoint(id);
      const endpoint = await this.#repository.getEndpoint(key, id);
      if (endpoint === undefined) throw notFound("endpoint");
      unchangedSince("endpoint", endpoint, expectedUpdatedAt);
      // Settings sent back as they are were taken by an earlier rule: an endpoint can always be
      // turned off by a form that sends the whole of it.
      const settings =
        input.settings === undefined ? undefined : meant(input.settings, endpoint.settings);
      if (settings !== undefined && canonicalJson(settings) !== canonicalJson(endpoint.settings)) {
        checkSettings(settings);
      }
      if (input.name !== undefined) await this.#checkEndpointName(key, input.name, id);
      const { partnerId } = input;
      if (partnerId !== undefined) await this.#checkEndpointPartner(endpoint, partnerId, used);
      const updated = merge(endpoint, { ...input, settings, updatedAt: this.#now() });
      const written =
        updated.name !== endpoint.name ||
        canonicalJson(updated.settings) !== canonicalJson(endpoint.settings);
      if (written || updated.enabled) await this.#checkAs2Endpoint(updated);
      await this.#repository.saveEndpoint(updated);
      return updated;
    });
  }

  /**
   * An `as2` endpoint has settings the gateway can use, and a pair of identifiers of its own: a
   * message names its sender and its receiver, and nothing else, so two endpoints with one pair
   * would take each other's messages, in one environment or in two. The database refuses the pair
   * as well (as2_endpoints_one_pair), for two requests at the same moment.
   */
  async #checkAs2Endpoint(endpoint: {
    readonly id: string | undefined;
    readonly environment: string;
    readonly kind: EndpointKind;
    readonly name: string;
    readonly partnerId: string | null;
    readonly settings: Readonly<Record<string, unknown>>;
    readonly enabled: boolean;
  }) {
    if (endpoint.kind !== "as2") return;
    const problem = as2EndpointProblem(endpoint);
    if (problem !== undefined) throw new ConfigurationError(400, problem);
    if (!endpoint.enabled) return;
    for (const { key } of this.environments()) {
      const others = (await this.#repository.listEndpoints(key)).filter(
        (other) => other.kind === "as2" && other.enabled && other.id !== endpoint.id,
      );
      if (others.some((other) => samePair(other.settings, endpoint.settings))) {
        throw new ConfigurationError(409, AS2_PAIR_TAKEN);
      }
      // The certificates are those of an identifier: whoever has one of them is that partner.
      const taken = others.some(
        (other) =>
          other.environment === endpoint.environment &&
          other.partnerId !== endpoint.partnerId &&
          other.settings["as2To"] === endpoint.settings["as2To"],
      );
      if (taken) {
        throw new ConfigurationError(
          409,
          "An endpoint of another partner has this AS2 identifier (as2To): an identifier belongs to one partner.",
        );
      }
    }
  }

  /**
   * The partner of an endpoint says whose files come through it, and in which direction: it is
   * corrected until the first file (#781). After it, the files received would change hands.
   */
  async #checkEndpointPartner(endpoint: Endpoint, partnerId: string | null, used: boolean) {
    if (partnerId === endpoint.partnerId) return;
    const { environment, id, name } = endpoint;
    if (
      partnerId !== null &&
      (await this.#repository.getPartner(environment, partnerId)) === undefined
    ) {
      throw new ConfigurationError(400, `There is no partner ${partnerId} in ${environment}.`);
    }
    const flow = (await this.#repository.listFlows(environment, { endpointId: id })).find(
      (candidate) => partnerId !== null && candidate.partnerId !== partnerId,
    );
    if (flow !== undefined) {
      throw new ConfigurationError(
        409,
        `Flow ${flow.id} (${flow.name}), of another partner, uses this endpoint.`,
      );
    }
    if (used) {
      throw new ConfigurationError(
        409,
        `Files came through the endpoint "${name}" already: its partner stays. Create another endpoint for the other partner.`,
      );
    }
  }

  async #checkEndpointName(environment: string, name: string, id: string | undefined) {
    const [same] = (await this.#repository.listEndpoints(environment, { name })).filter(
      (endpoint) => endpoint.id !== id,
    );
    if (same !== undefined) {
      throw new ConfigurationError(
        409,
        `An endpoint of ${environment} is already named "${name}".`,
      );
    }
  }

  // Mappings

  /** The mappings, by name, each with the number of its newest version. */
  listMappings(query?: ListQuery): Promise<ListedMapping[]> {
    return this.#repository.listMappings(query);
  }

  async getMapping(id: string): Promise<ListedMapping> {
    const mapping = await this.#repository.getMapping(id);
    if (mapping === undefined) throw notFound("mapping");
    return mapping;
  }

  async createMapping(input: { name: string }): Promise<ListedMapping> {
    return this.#repository.transaction(async () => {
      if ((await this.#repository.listMappings({ name: input.name })).length > 0) {
        throw new ConfigurationError(409, `A mapping is already named "${input.name}".`);
      }
      const mapping = {
        id: await this.#repository.nextId(),
        name: input.name,
        createdAt: this.#now(),
      };
      await this.#repository.saveMapping(mapping);
      return { ...mapping, latestVersion: null };
    });
  }

  /**
   * A page of the versions of a mapping, newest first, without their documents, and the number the
   * next page starts below, or null. A document is read on its own ({@link getVersion}).
   */
  async listVersions(
    mappingId: string,
    page: { readonly limit: number; readonly before?: number | undefined },
  ): Promise<{ items: MappingVersionInfo[]; next: number | null }> {
    if ((await this.#repository.getMapping(mappingId)) === undefined) throw notFound("mapping");
    const found = await this.#repository.listVersions(mappingId, {
      ...page,
      limit: page.limit + 1,
    });
    const items = found.slice(0, page.limit);
    return { items, next: found.length > page.limit ? (items.at(-1)?.version ?? null) : null };
  }

  /** What is known of a version without its document; undefined when there is none. */
  versionInfo(mappingId: string, version: number): Promise<MappingVersionInfo | undefined> {
    return this.#repository.getVersionInfo(mappingId, version);
  }

  async getVersion(mappingId: string, version: number): Promise<MappingVersion> {
    const found = await this.#repository.getVersion(mappingId, version);
    if (found === undefined)
      throw new ConfigurationError(404, `Mapping ${mappingId} has no version ${version}.`);
    return found;
  }

  /**
   * Runs a mapping version on one input, in a test environment only: nothing reaches production
   * (#141). The workers stop a run that loops or fills its memory.
   */
  async runMapping(environment: string, mappingId: string, version: number, input: unknown) {
    if (this.environment(environment).isProduction) {
      throw new ConfigurationError(
        409,
        "Mappings are tried on samples in a test environment only: nothing runs in production.",
      );
    }
    const found = await this.getVersion(mappingId, version);
    if (this.#fixtures.runInput === undefined) {
      // Not a 503: it would be the same each time it is asked.
      throw new ConfigurationError(
        501,
        "This api runs mappings in the translator (TRANSLATOR_URL), which does not run a single input yet: try the mapping with the local `libredi` CLI, or without TRANSLATOR_URL.",
      );
    }
    return this.#fixtures.runInput(found.document, input);
  }

  /** Adds a version, numbered after the last one. A version never changes once created. */
  async createVersion(mappingId: string, document: Readonly<Record<string, unknown>>) {
    await this.#checker.check(document);
    return this.#repository.transaction(async () => {
      await this.#repository.lockMapping(mappingId);
      const mapping = await this.#repository.getMapping(mappingId);
      if (mapping === undefined) throw notFound("mapping");
      const version: MappingVersion = {
        mappingId,
        version: (mapping.latestVersion ?? 0) + 1,
        status: "draft",
        sha256: documentSha256(document),
        document,
        createdAt: this.#now(),
        promotedAt: null,
      };
      await this.#repository.addVersion(version);
      return version;
    });
  }

  // Flows

  /** One flow of an environment, or undefined: for the replay of its messages. */
  flow(environment: string, id: string): Promise<Flow | undefined> {
    return this.#repository.getFlow(environment, id);
  }

  /**
   * The enabled flows that could handle a message that has none, by id (#680): those of its
   * partner in its direction, or when its partner is not known, those that take the files of its
   * endpoint.
   */
  flowsFor(message: RoutedMessage): Promise<Flow[]> {
    return this.#repository.flowsFor(message);
  }

  listFlows(environment: string, query?: ListQuery): Promise<Flow[]> {
    return this.#repository.listFlows(this.environment(environment).key, query);
  }

  async getFlow(environment: string, id: string): Promise<Flow> {
    const flow = await this.#repository.getFlow(this.environment(environment).key, id);
    if (flow === undefined) throw notFound("flow");
    return flow;
  }

  async createFlow(environment: string, input: NewFlowInput) {
    const key = this.#editable(environment);
    checkEnvelope(input.settings);
    checkAcceptTests(input.settings);
    checkValidation(input.validation);
    checkFileNames(input.direction, input.settings);
    checkOverrides(input);
    return this.#repository.transaction(async () => {
      const now = this.#now();
      const flow: Flow = {
        id: await this.#repository.nextId(),
        environment: key,
        partnerId: input.partnerId,
        name: input.name,
        direction: input.direction,
        syntax: input.syntax ?? "edifact",
        messageType: input.messageType,
        messageVersion: input.messageVersion,
        associationCode: input.associationCode ?? "",
        sourceEndpointId: input.sourceEndpointId ?? null,
        destinationEndpointId: input.destinationEndpointId ?? null,
        validation: input.validation ?? "strict",
        acknowledgement: input.acknowledgement ?? "none",
        settings: input.settings ?? {},
        enabled: input.enabled ?? true,
        mappings: input.mappings,
        createdAt: now,
        updatedAt: now,
      };
      await this.#checkFlow(flow, undefined);
      await this.#repository.saveFlow(flow);
      return flow;
    });
  }

  async updateFlow(
    environment: string,
    id: string,
    input: FlowUpdateInput,
    expectedUpdatedAt?: Date,
  ) {
    // What runs in production came through a promotion, and is stopped there at once (#782).
    const stops =
      input.enabled !== undefined &&
      Object.entries(input).every(([name, value]) => name === "enabled" || value === undefined);
    const key = stops ? this.environment(environment).key : this.#editable(environment);
    checkEnvelope(input.settings);
    checkAcceptTests(input.settings);
    return this.#repository.transaction(async () => {
      await this.#repository.lockFlow(id);
      const flow = await this.#repository.getFlow(key, id);
      if (flow === undefined) throw notFound("flow");
      unchangedSince("flow", flow, expectedUpdatedAt);
      // A client that reads a flow and sends it back whole gives what an earlier version stored.
      if (input.validation !== flow.validation) checkValidation(input.validation);
      checkFileNames(flow.direction, input.settings);
      if (input.settings !== undefined) checkOverrides({ ...flow, settings: input.settings });
      const updated = merge(flow, { ...input, updatedAt: this.#now() });
      await this.#checkFlow(updated, flow);
      await this.#repository.saveFlow(updated);
      return updated;
    });
  }

  /** The key of an environment where flows may be edited: not production. */
  #editable(environment: string): string {
    const found = this.environment(environment);
    if (found.isProduction) {
      throw new ConfigurationError(
        409,
        "Flows are not edited in production, but to enable or disable them: change the flow in a test environment, then promote it.",
      );
    }
    return found.key;
  }

  /**
   * What a flow refers to exists, in its environment, and no other flow handles its message, nor
   * takes its files. `before` is the flow that it changes: what was there already is left alone, so
   * that one saved before a rule can still be changed, and disabled, but not enabled again.
   */
  async #checkFlow(flow: Flow, before: Flow | undefined) {
    this.#checkParties(flow.settings["parties"]);
    if ((await this.#repository.getPartner(flow.environment, flow.partnerId)) === undefined) {
      throw new ConfigurationError(
        400,
        `There is no partner ${flow.partnerId} in ${flow.environment}.`,
      );
    }
    // What it chooses, and all of it when it starts: a flow saved before the rule does not run on.
    const starts = before === undefined || (flow.enabled && !before.enabled);
    const contrl = contrlEndpointOf(flow);
    const named =
      contrl === undefined || (!starts && contrl === contrlEndpointOf(before))
        ? undefined
        : (await this.#repository.listEndpoints(flow.environment, { name: contrl }))[0]?.id;
    const ends = (["sourceEndpointId", "destinationEndpointId"] as const).flatMap((end) => {
      const id = flow[end];
      return id === null ? [] : [{ id, chosen: starts || before[end] !== id }];
    });
    if (named !== undefined) ends.push({ id: named, chosen: true });
    // Those it chooses are held: their partner does not change before the flow is there.
    const held = new Set(ends.flatMap(({ id, chosen }) => (chosen ? [id] : [])));
    for (const id of [...held].sort()) await this.#repository.lockEndpoint(id);
    for (const { id, chosen } of ends) {
      const endpoint = await this.#repository.getEndpoint(flow.environment, id);
      if (endpoint === undefined) {
        throw new ConfigurationError(400, `There is no endpoint ${id} in ${flow.environment}.`);
      }
      if (chosen && ofAnother(flow, endpoint)) {
        throw new ConfigurationError(
          400,
          `Endpoint ${id} (${endpoint.name}) is of another partner: a flow uses the endpoints of its partner, and those of the ERP, which have none.`,
        );
      }
    }
    await this.#checkSource(flow, before);
    for (const step of flow.mappings) {
      if ((await this.#repository.getVersionInfo(step.mappingId, step.version)) === undefined) {
        throw new ConfigurationError(
          400,
          `Mapping ${step.mappingId} has no version ${step.version}.`,
        );
      }
    }
    await this.#checkEInvoiceFormat(flow);
    const { partnerId } = flow;
    const same = (await this.#repository.listFlows(flow.environment, { partnerId })).find(
      (other) => other.id !== flow.id && flowKey(other) === flowKey(flow),
    );
    if (same !== undefined) {
      throw new ConfigurationError(
        409,
        `Flow ${same.id} (${same.name}) already handles this message in ${flow.environment}.`,
      );
    }
  }

  /**
   * An ERP file does not say which flow it is for (#679): two outbound flows that take the files of
   * one endpoint would both be for it, and the files of one partner would go to another.
   */
  async #checkSource(flow: Flow, before: Flow | undefined) {
    const { sourceEndpointId } = flow;
    if (before?.enabled && !flow.enabled) await this.#checkStop(before);
    if (flow.direction !== "outbound" || !flow.enabled || sourceEndpointId === null) return;
    if (before?.enabled && before.sourceEndpointId === sourceEndpointId) return;
    // Of two that take it at the same moment, the second waits, and finds the first.
    await this.#repository.lockEndpoint(sourceEndpointId);
    const other = sameSource(
      flow,
      await this.#repository.listFlows(flow.environment, { endpointId: sourceEndpointId }),
    );
    if (other === undefined) return;
    throw new ConfigurationError(
      409,
      `Flow ${other.id} (${other.name}) already takes the files of this endpoint, and a file of the ERP does not say which flow it is for: give each outbound flow a source endpoint of its own.`,
      "SOURCE_TAKEN",
    );
  }

  /**
   * Of the flows that shared an endpoint before the rule, the first takes every file: stopping it
   * alone would send the files of its partner to the partner of the next one, without an error.
   */
  async #checkStop(flow: Flow) {
    const { sourceEndpointId } = flow;
    if (sourceEndpointId === null) return;
    await this.#repository.lockEndpoint(sourceEndpointId);
    const next = successor(
      flow,
      await this.#repository.getEndpoint(flow.environment, sourceEndpointId),
      await this.#repository.listFlows(flow.environment, { endpointId: sourceEndpointId }),
    );
    if (next === undefined) return;
    throw new ConfigurationError(
      409,
      `Flow ${next.id} (${next.name}) is for the files of the same endpoint too: with this flow stopped, it would take them all, those of this flow's partner included. Disable it first, or turn the endpoint off: nothing comes in through it then.`,
      "SOURCE_TAKEN",
    );
  }

  /**
   * The expected parties of a flow (`settings.parties`), by environment: each list is one the
   * worker can check, and each environment is one of the instance. Absent: no check.
   */
  #checkParties(parties: unknown) {
    if (parties === undefined) return;
    if (typeof parties !== "object" || parties === null || Array.isArray(parties)) {
      throw new ConfigurationError(400, "settings.parties is an object, by environment.");
    }
    for (const [environment, list] of Object.entries(parties)) {
      if (!this.#environments.some((known) => known.key === environment)) {
        throw new ConfigurationError(
          400,
          `settings.parties names "${environment}", which is not an environment of this instance.`,
        );
      }
      const problem = partiesProblem(list, `settings.parties.${environment}`);
      if (problem !== undefined) throw new ConfigurationError(400, `${problem}.`);
    }
  }

  /**
   * An e-invoice format (`settings.format`) is one the worker can write with: its data is typed by
   * hand, and a mistake said here is not found by the first invoice. The worker checks the formats
   * of ERP files when it reads the flow. Such a format writes the canonical invoice itself: the flow
   * is inbound, and has no mapping but the partner's.
   */
  async #checkEInvoiceFormat(flow: Flow) {
    const format = flow.settings["format"] as { format?: unknown } | null | undefined;
    if (format?.format !== "einvoice") return;
    try {
      loadEInvoiceFormat(format);
    } catch (error) {
      if (!(error instanceof EInvoiceFormatError)) throw error;
      throw new ConfigurationError(
        400,
        `settings.format is not a valid e-invoice format: ${error.message}.`,
      );
    }
    const about: unknown[] = [];
    // The documents, which can take 5 MiB each, are read for such a flow only (#581).
    for (const step of flow.mappings) {
      const version = await this.#repository.getVersion(step.mappingId, step.version);
      const source = version?.document["flow"] as
        | { canonical?: { documentType?: unknown } }
        | undefined;
      about.push(source?.canonical?.documentType);
    }
    if (flow.direction !== "inbound" || about.length > 1 || about.some((t) => t !== "invoice")) {
      throw new ConfigurationError(
        400,
        "An e-invoice format writes the canonical invoice itself: the flow is inbound and has one mapping, from the partner's message to a canonical invoice.",
      );
    }
  }

  /** The environment promotions go to. */
  #production(): Environment {
    const target = this.#environments.find((candidate) => candidate.isProduction);
    if (target === undefined) {
      throw new ConfigurationError(409, "This instance has no production environment.");
    }
    return target;
  }

  /**
   * The part of the gate that can take long: runs the fixtures of every mapping version of a
   * flow's chain. Outside any transaction and any lock (#655): a translator that does not answer
   * must hold up nobody else. What it says of a version holds for good, since the document of a
   * version never changes. A version that is not there has no check: {@link #gate} says so.
   */
  async #runFixtures(flow: Flow): Promise<CheckedVersion[]> {
    const checks: CheckedVersion[] = [];
    for (const step of flow.mappings) {
      const version = await this.#repository.getVersion(step.mappingId, step.version);
      const mapping = await this.#repository.getMapping(step.mappingId);
      if (version === undefined || mapping === undefined) continue;
      const fields = (version.document["fields"] ?? {}) as Parameters<
        typeof lowConfidenceFields
      >[0];
      checks.push({
        sha256: version.sha256,
        check: {
          mappingId: mapping.id,
          name: mapping.name,
          version: version.version,
          fixtures: withFixtureChecks(version.document, await this.#fixtures.run(version.document)),
          lowConfidence: lowConfidenceFields(fields),
        },
      });
    }
    return checks;
  }

  /**
   * The gate of a promotion, from the fixtures already run: finds the versions of the flow's chain,
   * and production's endpoints and partner by name. Changes nothing. A partner that production
   * does not have yet is carried over by the promotion, with its identifiers, unless one of them
   * already names another partner of production.
   */
  async #gate(
    source: string,
    target: string,
    flow: Flow,
    checked: readonly CheckedVersion[],
    /** Whether files came through an endpoint: found once, before the locks of a promotion. */
    used: Map<string, boolean> = new Map(),
  ) {
    const checks = checked.map(({ check }) => check);
    const problems: string[] = [];
    const warnings: string[] = [];
    const versions: MappingVersionInfo[] = [];
    for (const step of flow.mappings) {
      const version = await this.#repository.getVersionInfo(step.mappingId, step.version);
      // The fixtures ran on this very document.
      const check = checked.find(
        ({ check: done, sha256 }) =>
          done.mappingId === step.mappingId &&
          done.version === step.version &&
          sha256 === version?.sha256,
      )?.check;
      if (version !== undefined) versions.push(version);
      if (version === undefined || check === undefined) {
        problems.push(`Mapping ${step.mappingId} has no version ${step.version}.`);
        continue;
      }
      // A promotion freezes drafts; a retired version stays retired, and production runs none
      // (#452): it would fail every message of the flow there.
      if (version.status === "retired") {
        problems.push(
          `Mapping "${check.name}" version ${version.version} is retired: chain a version that is not.`,
        );
      }
    }
    if (flow.mappings.length === 0) problems.push("The flow has no mapping.");
    // Saved by a version that did not look: the worker would fail each message of the flow (#711).
    for (const check of [
      () => checkOverrides(flow),
      () => checkFileNames(flow.direction, flow.settings),
    ]) {
      try {
        check();
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error;
        problems.push(error.message);
      }
    }

    const inProduction = async (name: string): Promise<Endpoint | undefined> =>
      (await this.#repository.listEndpoints(target, { name }))[0];
    // Partners are matched by their name, and an endpoint without one is the ERP's.
    const ownerIn = async (environment: string, { partnerId }: Endpoint) =>
      partnerId === null
        ? "the ERP"
        : `the partner "${(await this.#repository.getPartner(environment, partnerId))?.name ?? partnerId}"`;
    const unused = async ({ id }: Endpoint) => {
      const known = used.get(id) ?? (await this.#repository.endpointUsed(id));
      used.set(id, known);
      return !known;
    };
    const given: Endpoint[] = [];
    const endpointIn = async (endpointId: string | null): Promise<Endpoint | null> => {
      if (endpointId === null) return null;
      const endpoint = await this.#repository.getEndpoint(source, endpointId);
      const match = endpoint === undefined ? undefined : await inProduction(endpoint.name);
      if (match === undefined) {
        const owner = endpoint === undefined ? "its partner" : await ownerIn(source, endpoint);
        problems.push(
          `Production has no endpoint named "${endpoint?.name ?? endpointId}": create it there first, for ${owner}${endpoint?.partnerId == null ? "" : " (create that partner there too, if it is not)"}.`,
        );
        return null;
      }
      await compare(endpoint, match);
      return match;
    };
    /** Whose files go through an endpoint: the same in both environments, and the flow's or the ERP's. */
    const compare = async (endpoint: Endpoint | undefined, match: Endpoint) => {
      const owner = endpoint === undefined ? "its partner" : await ownerIn(source, endpoint);
      if (endpoint !== undefined && ofAnother(flow, endpoint)) {
        problems.push(
          `The endpoint "${endpoint.name}" of ${source} is of ${owner}, and the flow is for another partner: give the flow an endpoint of its partner, or of the ERP.`,
        );
        return;
      }
      const there = await ownerIn(target, match);
      if (
        match.partnerId === null &&
        endpoint?.partnerId === flow.partnerId &&
        (await unused(match))
      ) {
        // Made there before the partner, which comes with the promotion: it is for that partner.
        if (!given.some(({ id }) => id === match.id)) given.push(match);
      } else if (there !== owner) {
        problems.push(
          `The endpoint "${match.name}" is of ${there} in production, and of ${owner} in ${source}: the files that go through it would be those of ${there}. Set its partner in production.`,
        );
      }
    };
    const sourceEndpoint = await endpointIn(flow.sourceEndpointId);
    if (sourceEndpoint?.enabled === false) {
      warnings.push(
        `The endpoint "${sourceEndpoint.name}" is turned off in production: no file comes in through it until it is turned on.`,
      );
    }
    const destinationEndpoint = await endpointIn(flow.destinationEndpointId);
    // The CONTRLs of an inbound flow go to an endpoint its settings name (the worker sends them
    // there, #452): production must have one of that name, or every CONTRL it sends would fail.
    let acknowledgementEndpoint: Endpoint | undefined;
    if (flow.direction === "inbound" && flow.acknowledgement === "contrl") {
      const named = contrlEndpointOf(flow);
      if (named === undefined) {
        problems.push(
          "The flow sends CONTRLs and names no endpoint to send them to (settings.acknowledgements.endpoint).",
        );
      } else {
        acknowledgementEndpoint = await inProduction(named);
        if (acknowledgementEndpoint === undefined) {
          problems.push(
            `Production has no endpoint named "${named}", where the flow sends its CONTRLs: create it there first.`,
          );
        } else {
          const [here] = await this.#repository.listEndpoints(source, { name: named });
          // Not made in test, where the CONTRLs then fail: in production, it is the partner's or the ERP's.
          const partnerId = acknowledgementEndpoint.partnerId === null ? null : flow.partnerId;
          await compare(here ?? { ...acknowledgementEndpoint, partnerId }, acknowledgementEndpoint);
        }
      }
    }

    const testPartner = await this.#repository.getPartner(source, flow.partnerId);
    let partner: { found: Partner } | { carry: Partner } | undefined;
    if (testPartner === undefined) {
      problems.push(`There is no partner ${flow.partnerId} in ${source}.`);
    } else {
      const { name } = testPartner;
      const [existing] = await this.#repository.listPartners(target, { name });
      if (existing !== undefined) {
        partner = { found: existing };
        const has = new Set(existing.identifiers.map(identifierText));
        const lacking = testPartner.identifiers
          .map(identifierText)
          .filter((identifier) => !has.has(identifier));
        if (lacking.length > 0) {
          warnings.push(
            `The partner "${existing.name}" has identifiers in ${source} that it does not have in production: ${lacking.slice(0, 20).join(", ")}. A file that names one of them is refused there until you add it.`,
          );
        }
        if (!existing.active) {
          warnings.push(
            `The partner "${existing.name}" is turned off in production: its files are refused until it is turned on.`,
          );
        }
      } else {
        // It would be turned off there too, and say so nowhere.
        if (!testPartner.active) {
          problems.push(
            `Production does not have the partner "${testPartner.name}", which is turned off in ${source}: turn it on there, or create it in production first.`,
          );
        }
        const clash = clashingIdentifier(
          testPartner,
          await this.#repository.partnersIdentifiedBy(
            target,
            testPartner.identifiers.map(({ value }) => value),
          ),
        );
        if (clash === undefined) partner = { carry: testPartner };
        else problems.push(clash);
      }
    }

    // The same message in production: same fields, with production's partner.
    const partnerId = partner !== undefined && "found" in partner ? partner.found.id : undefined;
    const flowsOfPartner =
      partnerId === undefined ? [] : await this.#repository.listFlows(target, { partnerId });
    const flowsThrough = (endpointId: string) => this.#repository.listFlows(target, { endpointId });
    const replaced = flowsOfPartner.find(
      (other) => flowKey(other) === flowKey({ ...flow, partnerId: other.partnerId }),
    );
    if (sourceEndpoint !== null) {
      const others = (await flowsThrough(sourceEndpoint.id)).filter(
        (other) => other.id !== replaced?.id,
      );
      const taken = sameSource({ ...flow, sourceEndpointId: sourceEndpoint.id }, others);
      if (flow.direction === "outbound" && flow.enabled && taken !== undefined) {
        problems.push(
          `The flow "${taken.name}" takes the files of the endpoint "${sourceEndpoint.name}" in production already, and a file of the ERP does not say which flow it is for: give this one a source endpoint of its own, or disable the other.`,
        );
      }
    }
    // The flow it replaces was the one that took the files of an endpoint others are for too.
    const leftId = replaced?.sourceEndpointId ?? null;
    const left =
      leftId === null || (flow.enabled && leftId === sourceEndpoint?.id)
        ? undefined
        : await this.#repository.getEndpoint(target, leftId);
    const next =
      replaced === undefined || left === undefined
        ? undefined
        : successor(replaced, left, await flowsThrough(left.id));
    if (next !== undefined && !flow.enabled) {
      problems.push(
        `The flow "${next.name}" is for the files of the same endpoint in production too: with this flow stopped, it would take them all, those of this flow's partner included. Disable it there first, or turn the endpoint off.`,
      );
    } else if (next !== undefined) {
      warnings.push(
        `The flow "${next.name}" takes the files of the endpoint "${left?.name}" of production from now on: the ERP must put those of this flow in its new endpoint.`,
      );
    }
    const older = flowsOfPartner.find(
      (other) =>
        other.enabled &&
        other.id !== replaced?.id &&
        flowKey({ ...other, associationCode: flow.associationCode }) ===
          flowKey({ ...flow, partnerId: other.partnerId }),
    );
    if (older !== undefined) {
      warnings.push(
        `Production keeps the flow "${older.name}", of the same message ${older.associationCode === "" ? "without an association code" : `with the association code ${older.associationCode}`}: disable it there if this one replaces it.`,
      );
    }
    for (const { id, name } of given) {
      const other = (await flowsThrough(id)).find((candidate) => candidate.partnerId !== partnerId);
      if (other === undefined) {
        warnings.push(
          `The endpoint "${name}" of production is of no partner yet: the promotion gives it to "${testPartner?.name ?? flow.partnerId}", whose files then come through it.`,
        );
      } else {
        problems.push(
          `The endpoint "${name}" of production is of no partner, and the flow "${other.name}" of another partner uses it: create one there for the partner of this flow, under another name in both environments.`,
        );
      }
    }
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...copied } = flow;
    // What production has already, as it is: not when it was changed, two changes may share an instant.
    const asItIs = (row: Endpoint | Partner | Flow | null | undefined) => {
      if (row == null) return null;
      const { createdAt: _created, updatedAt: _updated, ...kept } = row;
      return kept;
    };
    const digest = documentSha256({
      flow: copied,
      versions: versions.map(({ mappingId, version, sha256 }) => [mappingId, version, sha256]),
      sourceEndpoint: asItIs(sourceEndpoint),
      destinationEndpoint: asItIs(destinationEndpoint),
      acknowledgementEndpoint: asItIs(acknowledgementEndpoint),
      partner:
        partner === undefined
          ? null
          : "found" in partner
            ? asItIs(partner.found)
            : {
                name: partner.carry.name,
                active: partner.carry.active,
                identifiers: partner.carry.identifiers,
              },
      replaces: asItIs(replaced),
      given: given.map(({ id }) => id),
    });

    const passed =
      problems.length === 0 &&
      checks.every(
        (check) =>
          check.lowConfidence.length === 0 && check.fixtures.every((fixture) => fixture.passed),
      );
    const report: PromotionReport = { passed, digest, mappings: checks, problems, warnings };
    return {
      report,
      versions,
      sourceEndpoint,
      destinationEndpoint,
      acknowledgementEndpoint,
      partner,
      replaced,
      given,
    };
  }

  /**
   * What a promotion of the flow would answer, without promoting: the same gate, run now. The
   * console shows it before the button.
   */
  async checkPromotion(environment: string, id: string): Promise<PromotionReport> {
    const source = this.#editable(environment);
    const target = this.#production().key;
    const flow = await this.#repository.getFlow(source, id);
    if (flow === undefined) throw notFound("flow");
    return (await this.#gate(source, target, flow, await this.#runFixtures(flow))).report;
  }

  /**
   * Promotes a test flow to production: runs the gate, and refuses (PromotionRefused, nothing
   * changed) when a fixture fails, a field has low confidence or production lacks an endpoint the
   * flow uses. Otherwise freezes the versions and writes the production flow, replacing the one
   * that handles the same message. The fixtures run first, before the transaction and its lock on
   * production's partners (#655); the rest of the gate runs under them, on what is there then.
   *
   * `reviewed` is the digest of the report the caller read: a promotion that would put anything
   * else in production, or replace anything else there, is refused (#687). `record` runs in the
   * transaction, for the audit log: a promotion that cannot be recorded is not made (#696).
   */
  async promoteFlow(
    environment: string,
    id: string,
    options: {
      readonly reviewed: string;
      readonly record?: (promotion: Promotion) => Promise<void>;
    },
  ): Promise<Promotion> {
    const source = this.#editable(environment);
    const target = this.#production().key;
    const { reviewed } = options;
    const asReviewed = (digest: string) => {
      if (reviewed === digest) return;
      throw new ConfigurationError(
        409,
        "What the promotion would change in production is not what you reviewed: the flow, its partner or production changed since. Check the promotion again, then promote it.",
        PROMOTION_CHANGED,
      );
    };
    const asked = await this.#repository.getFlow(source, id);
    if (asked === undefined) throw notFound("flow");
    // At once when it changed already: the fixtures take their time.
    const used = new Map<string, boolean>();
    const found = await this.#gate(source, target, asked, [], used);
    asReviewed(found.report.digest);
    const checks = await this.#runFixtures(asked);
    return this.#repository.transaction(async () => {
      // The promotion may carry the partner into production, checked against its partners there.
      await this.#repository.lockPartners(target);
      // Nor does the flow change before it is there, or an endpoint of production that it uses.
      await this.#repository.lockFlow(id);
      // The one it replaces is stopped by a PATCH of its own (#782): a stop made at the same moment
      // is read below, and is not undone.
      if (found.replaced !== undefined) await this.#repository.lockFlow(found.replaced.id);
      const { sourceEndpoint, destinationEndpoint, acknowledgementEndpoint } = found;
      for (const endpoint of [sourceEndpoint, destinationEndpoint, acknowledgementEndpoint]) {
        if (endpoint != null) await this.#repository.lockEndpoint(endpoint.id);
      }
      const flow = await this.#repository.getFlow(source, id);
      if (flow === undefined) throw notFound("flow");
      if (JSON.stringify(flow.mappings) !== JSON.stringify(asked.mappings)) {
        throw new ConfigurationError(
          409,
          "The mappings of the flow changed while its fixtures ran: check it, then promote it again.",
          PROMOTION_CHANGED,
        );
      }
      const gate = await this.#gate(source, target, flow, checks, used);
      asReviewed(gate.report.digest);
      if (!gate.report.passed) throw new PromotionRefused(gate.report);

      const now = this.#now();
      for (const version of gate.versions) {
        if (version.status === "draft") {
          await this.#repository.promoteVersion(version.mappingId, version.version, now);
        }
      }
      if (gate.partner === undefined) throw new PromotionRefused(gate.report);
      let partner: Partner | undefined;
      if ("carry" in gate.partner) {
        // The partner reaches production with the flow: a copy, with its own id.
        partner = {
          ...gate.partner.carry,
          id: await this.#repository.nextId(),
          environment: target,
          createdAt: now,
          updatedAt: now,
        };
        await this.#repository.savePartner(partner);
      }
      const promoted: Flow = {
        ...flow,
        id: gate.replaced?.id ?? (await this.#repository.nextId()),
        environment: target,
        partnerId: partner?.id ?? (gate.partner as { found: Partner }).found.id,
        sourceEndpointId: gate.sourceEndpoint?.id ?? null,
        destinationEndpointId: gate.destinationEndpoint?.id ?? null,
        settings: withoutTestIndicator(flow.settings),
        // A flow stored as lenient by an earlier version was strict all along (#704).
        validation: "strict",
        createdAt: gate.replaced?.createdAt ?? now,
        updatedAt: now,
      };
      const endpoints = gate.given.map((endpoint) => ({
        ...endpoint,
        partnerId: promoted.partnerId,
        updatedAt: now,
      }));
      for (const endpoint of endpoints) await this.#repository.saveEndpoint(endpoint);
      await this.#repository.saveFlow(promoted);
      const promotion = {
        endpoints,
        flow: promoted,
        report: gate.report,
        partner,
        replaced: gate.replaced !== undefined,
      };
      await options.record?.(promotion);
      return promotion;
    });
  }
}
