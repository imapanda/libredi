import { partiesProblem } from "@libredi/edifact";
import { canonicalJson, documentSha256 } from "@libredi/mapping/digest";
import { type Overrides, validateOverrides } from "@libredi/registry";
import { endpointMaxFileBytes } from "../messages/partner-limits.ts";
import type { KnownEndpoint, KnownPartner } from "../messages/ports.ts";
import { MappingChecker } from "./document-checker.ts";
import {
  type FixtureResult,
  type FixtureRunner,
  lowConfidenceFields,
  PooledFixtureRunner,
  withFixtureChecks,
} from "./mappings.ts";
import {
  DEFAULT_ENVIRONMENTS,
  type Endpoint,
  type EndpointKind,
  type Environment,
  type Flow,
  type FlowMapping,
  flowKey,
  type ListedMapping,
  type MappingVersion,
  type MappingVersionInfo,
  type Partner,
  type PartnerIdentifier,
} from "./model.ts";
import { type ConfigurationRepository, InMemoryConfigurationRepository } from "./repository.ts";

/** A configuration request the service refuses, with the HTTP status that says why. */
export class ConfigurationError extends Error {
  override readonly name = "ConfigurationError";
  readonly statusCode: number;
  /** The message is written for the caller, a 503 included: the problem shows it (problem.ts). */
  readonly expose = true;
  constructor(statusCode: 400 | 404 | 409 | 503, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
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
  readonly mappings: readonly MappingCheck[];
  readonly problems: readonly string[];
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
function isSecretReference(value: unknown): boolean {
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
      if (words(name).at(-1) === "auth" && !plain && typeof inner === "object") {
        const login = Object.entries(inner).filter(([part]) => LOGIN.has(part.toLowerCase()));
        walk(Object.fromEntries(login), path, depth + 1);
        for (const [part, value] of Object.entries(inner)) {
          if (LOGIN.has(part.toLowerCase()) || value === null || typeof value === "boolean")
            continue;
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
 * Partners, endpoints, mappings and flows. Configuration is made in a test environment and
 * reaches production by promotion only, through the fixtures of its mappings
 * (docs/architecture.md): flows cannot be created or changed in production directly.
 */
export class ConfigurationService {
  readonly #repository: ConfigurationRepository;
  readonly #fixtures: FixtureRunner;
  readonly #checker: MappingChecker;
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
    this.#fixtures = options.fixtures ?? new PooledFixtureRunner();
    this.#checker = options.checker ?? new MappingChecker();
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
    await Promise.all([this.#fixtures.close?.(), this.#checker.close()]);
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
  listPartners(environment: string): Promise<Partner[]> {
    return this.#repository.listPartners(this.environment(environment).key);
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
  ) {
    const key = this.environment(environment).key;
    return this.#repository.transaction(async () => {
      await this.#repository.lockPartners(key);
      const partner = await this.#repository.getPartner(key, id);
      if (partner === undefined) throw notFound("partner");
      if (input.name !== undefined) await this.#checkPartnerName(key, input.name, id);
      if (input.identifiers !== undefined) {
        await this.#checkIdentifiers(key, input.identifiers, id);
      }
      const updated = merge(partner, { ...input, updatedAt: this.#now() });
      await this.#repository.savePartner(updated);
      return updated;
    });
  }

  /** A name is unique in an environment: promotion finds production's partner by it. */
  async #checkPartnerName(environment: string, name: string, id: string | undefined) {
    const same = (await this.#repository.listPartners(environment)).find(
      (partner) => partner.name === name && partner.id !== id,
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
    for (const other of await this.#repository.listPartners(environment)) {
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

  listEndpoints(environment: string): Promise<Endpoint[]> {
    return this.#repository.listEndpoints(this.environment(environment).key);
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
      settings?: Readonly<Record<string, unknown>> | undefined;
      enabled?: boolean | undefined;
    },
    /** The settings to save, of those given and those saved: for a caller that reads them masked. */
    meant: (given: Settings, saved: Settings) => Settings = (given) => given,
  ) {
    const key = this.environment(environment).key;
    return this.#repository.transaction(async () => {
      const endpoint = await this.#repository.getEndpoint(key, id);
      if (endpoint === undefined) throw notFound("endpoint");
      // Settings sent back as they are were taken by an earlier rule: an endpoint can always be
      // turned off by a form that sends the whole of it.
      const settings =
        input.settings === undefined ? undefined : meant(input.settings, endpoint.settings);
      if (settings !== undefined && canonicalJson(settings) !== canonicalJson(endpoint.settings)) {
        checkSettings(settings);
      }
      if (input.name !== undefined) await this.#checkEndpointName(key, input.name, id);
      const updated = merge(endpoint, { ...input, settings, updatedAt: this.#now() });
      await this.#repository.saveEndpoint(updated);
      return updated;
    });
  }

  async #checkEndpointName(environment: string, name: string, id: string | undefined) {
    const same = (await this.#repository.listEndpoints(environment)).find(
      (endpoint) => endpoint.name === name && endpoint.id !== id,
    );
    if (same !== undefined) {
      throw new ConfigurationError(
        409,
        `An endpoint of ${environment} is already named "${name}".`,
      );
    }
  }

  // Mappings

  /** Every mapping, by name, with the number of its newest version. */
  listMappings(): Promise<ListedMapping[]> {
    return this.#repository.listMappings();
  }

  async createMapping(input: { name: string }): Promise<ListedMapping> {
    return this.#repository.transaction(async () => {
      if ((await this.#repository.listMappings()).some((mapping) => mapping.name === input.name)) {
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
      throw new ConfigurationError(
        503,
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

  listFlows(environment: string): Promise<Flow[]> {
    return this.#repository.listFlows(this.environment(environment).key);
  }

  async createFlow(environment: string, input: NewFlowInput) {
    const key = this.#editable(environment);
    checkEnvelope(input.settings);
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
      await this.#checkFlow(flow);
      await this.#repository.saveFlow(flow);
      return flow;
    });
  }

  async updateFlow(environment: string, id: string, input: FlowUpdateInput) {
    const key = this.#editable(environment);
    checkEnvelope(input.settings);
    return this.#repository.transaction(async () => {
      const flow = await this.#repository.getFlow(key, id);
      if (flow === undefined) throw notFound("flow");
      checkFileNames(flow.direction, input.settings);
      if (input.settings !== undefined) checkOverrides({ ...flow, settings: input.settings });
      const updated = merge(flow, { ...input, updatedAt: this.#now() });
      await this.#checkFlow(updated);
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
        "Flows are not edited in production: change the flow in a test environment, then promote it.",
      );
    }
    return found.key;
  }

  /** What a flow refers to exists, in its environment, and no other flow handles its message. */
  async #checkFlow(flow: Flow) {
    this.#checkParties(flow.settings["parties"]);
    if ((await this.#repository.getPartner(flow.environment, flow.partnerId)) === undefined) {
      throw new ConfigurationError(
        400,
        `There is no partner ${flow.partnerId} in ${flow.environment}.`,
      );
    }
    for (const endpointId of [flow.sourceEndpointId, flow.destinationEndpointId]) {
      if (
        endpointId !== null &&
        (await this.#repository.getEndpoint(flow.environment, endpointId)) === undefined
      ) {
        throw new ConfigurationError(
          400,
          `There is no endpoint ${endpointId} in ${flow.environment}.`,
        );
      }
    }
    for (const step of flow.mappings) {
      if ((await this.#repository.getVersionInfo(step.mappingId, step.version)) === undefined) {
        throw new ConfigurationError(
          400,
          `Mapping ${step.mappingId} has no version ${step.version}.`,
        );
      }
    }
    const same = (await this.#repository.listFlows(flow.environment)).find(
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
  async #gate(source: string, target: string, flow: Flow, checked: readonly CheckedVersion[]) {
    const checks = checked.map(({ check }) => check);
    const problems: string[] = [];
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
      if (version === undefined || check === undefined) {
        problems.push(`Mapping ${step.mappingId} has no version ${step.version}.`);
        continue;
      }
      versions.push(version);
      // A promotion freezes drafts; a retired version stays retired, and production runs none
      // (#452): it would fail every message of the flow there.
      if (version.status === "retired") {
        problems.push(
          `Mapping "${check.name}" version ${version.version} is retired: chain a version that is not.`,
        );
      }
    }
    if (flow.mappings.length === 0) problems.push("The flow has no mapping.");

    const production = await this.#repository.listEndpoints(target);
    const endpointIn = async (endpointId: string | null): Promise<string | null> => {
      if (endpointId === null) return null;
      const endpoint = await this.#repository.getEndpoint(source, endpointId);
      const match = production.find((candidate) => candidate.name === endpoint?.name);
      if (match === undefined) {
        problems.push(
          `Production has no endpoint named "${endpoint?.name ?? endpointId}": create it there first.`,
        );
        return null;
      }
      return match.id;
    };
    const sourceEndpointId = await endpointIn(flow.sourceEndpointId);
    const destinationEndpointId = await endpointIn(flow.destinationEndpointId);
    // The CONTRLs of an inbound flow go to an endpoint its settings name (the worker sends them
    // there, #452): production must have one of that name, or every CONTRL it sends would fail.
    if (flow.direction === "inbound" && flow.acknowledgement === "contrl") {
      const acknowledgements = flow.settings["acknowledgements"];
      const named =
        typeof acknowledgements === "object" && acknowledgements !== null
          ? (acknowledgements as Record<string, unknown>)["endpoint"]
          : undefined;
      if (typeof named !== "string" || named === "") {
        problems.push(
          "The flow sends CONTRLs and names no endpoint to send them to (settings.acknowledgements.endpoint).",
        );
      } else if (!production.some((candidate) => candidate.name === named)) {
        problems.push(
          `Production has no endpoint named "${named}", where the flow sends its CONTRLs: create it there first.`,
        );
      }
    }

    const testPartner = await this.#repository.getPartner(source, flow.partnerId);
    let partner: { id: string } | { carry: Partner } | undefined;
    if (testPartner === undefined) {
      problems.push(`There is no partner ${flow.partnerId} in ${source}.`);
    } else {
      const partners = await this.#repository.listPartners(target);
      const existing = partners.find((candidate) => candidate.name === testPartner.name);
      if (existing !== undefined) {
        partner = { id: existing.id };
      } else {
        const clash = clashingIdentifier(testPartner, partners);
        if (clash === undefined) partner = { carry: testPartner };
        else problems.push(clash);
      }
    }

    const passed =
      problems.length === 0 &&
      checks.every(
        (check) =>
          check.lowConfidence.length === 0 && check.fixtures.every((fixture) => fixture.passed),
      );
    const report: PromotionReport = { passed, mappings: checks, problems };
    return { report, versions, sourceEndpointId, destinationEndpointId, partner };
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
   */
  async promoteFlow(
    environment: string,
    id: string,
  ): Promise<{ flow: Flow; report: PromotionReport }> {
    const source = this.#editable(environment);
    const target = this.#production().key;
    const asked = await this.#repository.getFlow(source, id);
    if (asked === undefined) throw notFound("flow");
    const checks = await this.#runFixtures(asked);
    return this.#repository.transaction(async () => {
      // The promotion may carry the partner into production, checked against its partners there.
      await this.#repository.lockPartners(target);
      const flow = await this.#repository.getFlow(source, id);
      if (flow === undefined) throw notFound("flow");
      if (JSON.stringify(flow.mappings) !== JSON.stringify(asked.mappings)) {
        throw new ConfigurationError(
          409,
          "The mappings of the flow changed while its fixtures ran: check it, then promote it again.",
        );
      }
      const gate = await this.#gate(source, target, flow, checks);
      if (!gate.report.passed) throw new PromotionRefused(gate.report);

      const now = this.#now();
      for (const version of gate.versions) {
        if (version.status === "draft") {
          await this.#repository.promoteVersion(version.mappingId, version.version, now);
        }
      }
      let partnerId: string;
      if (gate.partner === undefined) throw new PromotionRefused(gate.report);
      if ("id" in gate.partner) {
        partnerId = gate.partner.id;
      } else {
        // The partner reaches production with the flow: a copy, with its own id.
        partnerId = await this.#repository.nextId();
        await this.#repository.savePartner({
          ...gate.partner.carry,
          id: partnerId,
          environment: target,
          createdAt: now,
          updatedAt: now,
        });
      }
      // The same message in production: same fields, with production's partner.
      const existing = (await this.#repository.listFlows(target)).find(
        (other) => flowKey(other) === flowKey({ ...flow, partnerId }),
      );
      const promoted: Flow = {
        ...flow,
        id: existing?.id ?? (await this.#repository.nextId()),
        environment: target,
        partnerId,
        sourceEndpointId: gate.sourceEndpointId,
        destinationEndpointId: gate.destinationEndpointId,
        settings: withoutTestIndicator(flow.settings),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await this.#repository.saveFlow(promoted);
      return { flow: promoted, report: gate.report };
    });
  }
}
