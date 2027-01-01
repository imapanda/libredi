import { randomBytes } from "node:crypto";
import {
  type AlertSettings,
  type Channel,
  checkNewSettings,
  type Environment,
} from "@libredi/alerts";

/** Settings the alerts package refuses, with every problem, in plain language (HTTP 400). */
export class InvalidAlertSettings extends Error {
  override readonly name = "InvalidAlertSettings";
  readonly statusCode = 400;
}

/** Settings saved from older ones than those there are (HTTP 409, #687). */
export class AlertSettingsChanged extends Error {
  override readonly name = "AlertSettingsChanged";
  readonly statusCode = 409;
  readonly problemCode = "CHANGED_SINCE_READ";
  constructor() {
    super(
      "The alert settings were saved by someone else after you read them: read them again, then make your change.",
    );
  }
}

/** A test alert asked while another waits for the environment's next sweep (HTTP 409). */
export class TestAlertWaiting extends Error {
  override readonly name = "TestAlertWaiting";
  readonly statusCode = 409;
}

/** A test alert asked without a channel to send it to (HTTP 409). */
export class NoAlertChannel extends Error {
  override readonly name = "NoAlertChannel";
  readonly statusCode = 409;
}

/**
 * A channel as the api takes it: it names the outbound endpoint of the connectors that sends it,
 * which holds the server, its credentials and the webhook's signing secret. No secret here.
 */
export type ChannelInput =
  | { readonly type: "email"; readonly to: readonly string[]; readonly endpoint: string }
  | { readonly type: "webhook"; readonly url: string; readonly endpoint: string };

export type SettingsInput = Omit<AlertSettings, "environment" | "channels"> & {
  readonly channels: readonly ChannelInput[];
};

/** Settings as saved, and when. */
export interface SavedAlertSettings {
  /** Undefined when what is saved cannot be used: a row edited by hand. */
  readonly settings: AlertSettings | undefined;
  readonly savedAt: Date;
}

/** checkSettings asks a webhook for a secret; the endpoint of the connectors holds it. */
export const SIGNED_BY_THE_ENDPOINT = "x".repeat(32);

/** A test alert asked for an environment: `id` is the event id its receivers see (64 hex). */
export interface TestAlert {
  readonly id: string;
  readonly environment: Environment;
}

/**
 * Where a test alert is asked: api.alert_tests (migration 0030), which the next sweep of the
 * environment takes, once, to send it to each channel through the connectors, the only service
 * that reaches the Internet (ADR 10), like any alert. In memory for the tests.
 */
export interface AlertOutbox {
  /** Records the request: false when one already waits for the environment's next sweep. */
  request(alert: TestAlert): Promise<boolean>;
}

/** In memory, with no sweep to take them: every request after the first of an environment waits. */
export class MemoryAlertOutbox implements AlertOutbox {
  readonly requested: TestAlert[] = [];
  async request(alert: TestAlert): Promise<boolean> {
    if (this.requested.some((waiting) => waiting.environment === alert.environment)) return false;
    this.requested.push(alert);
    return true;
  }
}

/**
 * Where settings are kept: api.alert_settings (migration 0030) when the api has a database, which
 * the worker's sweeps read; in memory for the tests and a database-less api.
 */
export interface AlertSettingsRepository {
  get(environment: Environment): Promise<SavedAlertSettings | undefined>;
  /**
   * Saves them, and answers when; undefined when those saved are not the ones the caller read,
   * `expectedSavedAt` (null: none were saved).
   */
  save(settings: AlertSettings, expectedSavedAt?: Date | null): Promise<Date | undefined>;
}

export class MemoryAlertSettingsRepository implements AlertSettingsRepository {
  readonly #settings = new Map<Environment, SavedAlertSettings>();
  async get(environment: Environment) {
    return this.#settings.get(environment);
  }
  async save(settings: AlertSettings, expectedSavedAt?: Date | null) {
    const before = this.#settings.get(settings.environment)?.savedAt ?? null;
    if (expectedSavedAt !== undefined && before?.getTime() !== expectedSavedAt?.getTime()) {
      return undefined;
    }
    const savedAt = new Date();
    this.#settings.set(settings.environment, { settings, savedAt });
    return savedAt;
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
    return (await this.#repository.get(environment))?.settings ?? defaultSettings(environment);
  }

  /**
   * The settings and when they were saved, null when never. The defaults are answered then, and for
   * settings that cannot be used: saving over these names when they were saved.
   */
  async view(environment: Environment): Promise<{ settings: AlertSettings; savedAt: Date | null }> {
    const saved = await this.#repository.get(environment);
    return {
      settings: saved?.settings ?? defaultSettings(environment),
      savedAt: saved?.savedAt ?? null,
    };
  }

  /**
   * Replaces the settings, checked as the worker checks its file: each channel names its endpoint,
   * and a webhook's secret is the endpoint's. The console that alerts link to is reached over https,
   * or on the machine itself (#634).
   */
  async save(
    environment: Environment,
    input: SettingsInput,
    expectedSavedAt?: Date | null,
  ): Promise<{ settings: AlertSettings; savedAt: Date }> {
    const channels = input.channels.map(
      (channel): Channel =>
        channel.type === "email"
          ? { type: "email", to: [...channel.to], endpoint: channel.endpoint }
          : { type: "webhook", url: channel.url, secret: "", endpoint: channel.endpoint },
    );
    const settings: AlertSettings = { ...input, environment, channels };
    const problems = checkNewSettings({
      ...settings,
      channels: channels.map((channel) =>
        channel.type === "webhook" ? { ...channel, secret: SIGNED_BY_THE_ENDPOINT } : channel,
      ),
    });
    if (problems.length > 0) {
      throw new InvalidAlertSettings(`The settings cannot be saved: ${problems.join("; ")}.`);
    }
    const savedAt = await this.#repository.save(settings, expectedSavedAt);
    if (savedAt === undefined) throw new AlertSettingsChanged();
    return { settings, savedAt };
  }

  /**
   * Asks for a test alert to every channel of the settings saved through the api: the next sweep
   * of the environment sends it, within a minute. Without saved settings with a channel, 409:
   * the api cannot tell the channels of the worker's file. While another waits, 409 too, unless
   * it has waited 10 minutes: no sweep takes it, and the new one replaces it.
   */
  async sendTest(environment: Environment): Promise<{ id: string; channels: number }> {
    const saved = await this.#repository.get(environment);
    const channels = saved?.settings?.channels.length ?? 0;
    if (channels === 0) {
      throw new NoAlertChannel(
        "There is no saved channel to send a test alert to: save settings with a channel first.",
      );
    }
    const id = randomBytes(32).toString("hex");
    if (!(await this.#outbox.request({ id, environment }))) {
      throw new TestAlertWaiting(
        "A test alert already waits for the next sweep of this environment, within a minute.",
      );
    }
    return { id, channels };
  }
}
