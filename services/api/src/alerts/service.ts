import { randomUUID } from "node:crypto";
import { type AlertSettings, type Channel, checkSettings, type Environment } from "@libredi/alerts";

/** Settings the alerts package refuses, with every problem, in plain language (HTTP 400). */
export class InvalidAlertSettings extends Error {
  override readonly name = "InvalidAlertSettings";
  readonly statusCode = 400;
}

/** A test alert asked without a channel to send it to (HTTP 409). */
export class NoAlertChannel extends Error {
  override readonly name = "NoAlertChannel";
  readonly statusCode = 409;
}

/** A webhook as the console sends it: without `secret`, the saved one is kept. */
export type ChannelInput =
  | { readonly type: "email"; readonly to: readonly string[] }
  | { readonly type: "webhook"; readonly url: string; readonly secret?: string | undefined };

export type SettingsInput = Omit<AlertSettings, "environment" | "channels"> & {
  readonly channels: readonly ChannelInput[];
};

/** A test alert, as it leaves for one channel. */
export interface TestAlert {
  readonly id: string;
  readonly environment: Environment;
  readonly consoleUrl: string;
  readonly channel: Channel;
}

/**
 * How alerts leave the api: as jobs of the connectors, the only service that reaches the Internet
 * (ADR 10), which sign the webhooks and speak SMTP. In memory until that queue is wired; the test
 * alerts are then kept here.
 */
export interface AlertOutbox {
  send(alert: TestAlert): Promise<void>;
}

export class MemoryAlertOutbox implements AlertOutbox {
  readonly sent: TestAlert[] = [];
  async send(alert: TestAlert): Promise<void> {
    this.sent.push(alert);
  }
}

/** Where settings are kept: in memory until the M3 schema has a table for them. */
export interface AlertSettingsRepository {
  get(environment: Environment): Promise<AlertSettings | undefined>;
  save(settings: AlertSettings): Promise<void>;
}

export class MemoryAlertSettingsRepository implements AlertSettingsRepository {
  readonly #settings = new Map<Environment, AlertSettings>();
  async get(environment: Environment) {
    return this.#settings.get(environment);
  }
  async save(settings: AlertSettings) {
    this.#settings.set(settings.environment, settings);
  }
}

/** Before anything is saved: alert on failed messages, nowhere yet. */
export function defaultSettings(environment: Environment): AlertSettings {
  return {
    environment,
    failed: true,
    stuckAfterMinutes: 60,
    acknowledgementWithinMinutes: null,
    consoleUrl: "http://localhost:8080",
    channels: [],
  };
}

export class AlertSettingsService {
  readonly #repository: AlertSettingsRepository;
  readonly #outbox: AlertOutbox;

  constructor(
    repository: AlertSettingsRepository = new MemoryAlertSettingsRepository(),
    outbox: AlertOutbox = new MemoryAlertOutbox(),
  ) {
    this.#repository = repository;
    this.#outbox = outbox;
  }

  async get(environment: Environment): Promise<AlertSettings> {
    return (await this.#repository.get(environment)) ?? defaultSettings(environment);
  }

  /** Replaces the settings, keeping the secret of a webhook sent without one. */
  async save(environment: Environment, input: SettingsInput): Promise<AlertSettings> {
    const saved = await this.get(environment);
    const problems: string[] = [];
    const channels = input.channels.map((channel, index): Channel => {
      if (channel.type === "email") return { type: "email", to: [...channel.to] };
      const kept = saved.channels.find(
        (old): old is Extract<Channel, { type: "webhook" }> =>
          old.type === "webhook" && old.url === channel.url,
      );
      const secret = channel.secret ?? kept?.secret;
      if (secret === undefined) {
        problems.push(`channels[${index}]: a new webhook needs a secret`);
        return { type: "webhook", url: channel.url, secret: "" };
      }
      return { type: "webhook", url: channel.url, secret };
    });
    if (problems.length === 0) {
      problems.push(...checkSettings({ ...input, environment, channels }));
    }
    if (problems.length > 0) {
      throw new InvalidAlertSettings(`The settings cannot be saved: ${problems.join("; ")}.`);
    }
    const settings: AlertSettings = { ...input, environment, channels };
    await this.#repository.save(settings);
    return settings;
  }

  /** Hands a test alert to the outbox for every channel of the saved settings. */
  async sendTest(environment: Environment): Promise<{ id: string; channels: number }> {
    const settings = await this.get(environment);
    if (settings.channels.length === 0) {
      throw new NoAlertChannel("There is no channel to send a test alert to: add one first.");
    }
    const id = `test-${randomUUID()}`;
    for (const channel of settings.channels) {
      await this.#outbox.send({ id, environment, consoleUrl: settings.consoleUrl, channel });
    }
    return { id, channels: settings.channels.length };
  }
}
