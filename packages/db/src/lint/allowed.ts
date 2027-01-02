import type { Rule } from "./rules.ts";

/*
 * What the linter finds in migrations that were merged before it existed, and why each is safe. A
 * merged migration never changes (the runner refuses it), so the reason is here. A new migration
 * gives its reasons in its own file, above the statement: `-- lint: allow <rule>: <reason>`.
 */

export interface Allowance {
  readonly version: number;
  readonly rule: Rule;
  /** The object the finding names. */
  readonly object: string;
  readonly reason: string;
}

const NOT_ROLLING =
  "0022 is not expand then contract: the api and the connectors stop for the upgrade and start together on the new version (docs/upgrades.md)";

export const ALLOWED: readonly Allowance[] = [
  {
    version: 22,
    rule: "contract-step",
    object: "connectors.endpoint_secret",
    reason: NOT_ROLLING,
  },
  {
    version: 22,
    rule: "contract-step",
    object: "connectors.endpoint_secrets_to_rewrap",
    reason: NOT_ROLLING,
  },
  {
    version: 22,
    rule: "unchecked-sql",
    object: "DO",
    reason:
      "two REVOKE and two GRANT EXECUTE on the functions it has just created, for the connectors",
  },
  {
    version: 22,
    rule: "contract-step",
    object: "api.endpoints, api.environments",
    reason:
      "the columns the api of the previous release writes are granted again in the next statement, and it never wrote the environment of an endpoint nor an environment",
  },
  {
    version: 27,
    rule: "large-index",
    object: "messages_partner_recorded",
    reason:
      "1.35 s on 2,081,612 rows of api.messages, with recorded_at set on all of them, where an upgrade has it on none",
  },
  {
    version: 28,
    rule: "contract-step",
    object: "api.environments",
    reason:
      "no release of the api writes the environments: the runner creates them (environments.ts)",
  },
  {
    version: 32,
    rule: "contract-step",
    object: "pgmq.notify_insert_throttle",
    reason:
      "the trigger of pgmq.send updates last_notified_at only, which is granted again in the next statement",
  },
  {
    version: 32,
    rule: "unchecked-sql",
    object: "DO",
    reason:
      "a REVOKE EXECUTE on five functions, which the worker of the previous release calls through functions that run as their owner",
  },
  {
    version: 33,
    rule: "contract-step",
    object: "api.worker_flow",
    reason:
      "created again in the next statement with the same arguments, columns and grant; only the type of `mappings` changes, from jsonb to json, which the driver reads alike",
  },
];
