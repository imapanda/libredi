/** The environments of Libredi: test and production never share an alert. */
export type Environment = "test" | "production";

/** Where alerts go. */
export type Channel =
  | {
      readonly type: "email";
      /** The addresses, one alert email to all of them. */
      readonly to: readonly string[];
      /** The outbound endpoint of the connectors that sends it (SMTP), by name (#315). */
      readonly endpoint?: string;
    }
  | {
      readonly type: "webhook";
      /** Where the event is posted: https, or http on the machine itself (a local relay). */
      readonly url: string;
      /** Signs every request (`Libredi-Signature`), so the receiver knows it comes from Libredi. */
      readonly secret: string;
      /** The outbound endpoint of the connectors that posts it (webhook), by name (#315). */
      readonly endpoint?: string;
    };

/** What alerts, and where, in one environment. */
export interface AlertSettings {
  readonly environment: Environment;
  /** Alert when a message moves to `failed`. */
  readonly failed: boolean;
  /**
   * Alert when a message stays this long in a step of processing (received, parsed, validated,
   * mapped). `null`: never.
   */
  readonly stuckAfterMinutes: number | null;
  /**
   * Alert when a delivered message has no acknowledgement (CONTRL, MDN) after this long. `null`:
   * never, for partners that do not acknowledge.
   */
  readonly acknowledgementWithinMinutes: number | null;
  /**
   * The address of the console, such as `https://libredi.example.com`: alerts link to it. https,
   * or http on the machine itself ({@link consoleUrlProblem}).
   */
  readonly consoleUrl: string;
  readonly channels: readonly Channel[];
}

/** What an address may not hold: spaces, controls, and what would start a header or a list. */
const FORBIDDEN = /[\s<>()",;:\\[\]]/;

/**
 * A plain address `local@domain.tld`, checked without a regular expression that backtracks: one
 * `@`, nothing forbidden, and a domain of non-empty labels.
 */
function isEmail(address: string): boolean {
  if (address.length > 254 || FORBIDDEN.test(address)) return false;
  const at = address.indexOf("@");
  if (at < 1 || at !== address.lastIndexOf("@")) return false;
  const labels = address.slice(at + 1).split(".");
  return labels.length >= 2 && labels.every((label) => label.length > 0);
}
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function webUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function minutes(value: number | null, name: string): string[] {
  if (value === null) return [];
  return Number.isSafeInteger(value) && value >= 1 && value <= 7 * 24 * 60
    ? []
    : [`${name} must be a whole number of minutes from 1 to 10080 (a week), or null`];
}

/** The name of an endpoint of the connectors, as `transport.deliver` takes it. */
const ENDPOINT = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * Why the address of the console should not be in alerts, or undefined (#634). Their readers
 * follow its links and sign in there: over plain http to another machine, the link and the token
 * can be read and changed on the way, and credentials in it would go to every reader.
 */
export function consoleUrlProblem(consoleUrl: string): string | undefined {
  const url = webUrl(consoleUrl);
  if (url === undefined) return undefined; // checkSettings says so
  if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
    return "consoleUrl must use https (http only to this machine)";
  }
  return url.username !== "" || url.password !== ""
    ? "consoleUrl must not hold credentials: every alert carries it"
    : undefined;
}

/**
 * What is wrong with settings that are about to be saved: what {@link checkSettings} says, and
 * {@link consoleUrlProblem}. Apart, so that settings saved or written in the worker's file before
 * that rule keep alerting: a link over http is better than no alert.
 */
export function checkNewSettings(settings: AlertSettings): string[] {
  const console = consoleUrlProblem(settings.consoleUrl);
  return [...checkSettings(settings), ...(console === undefined ? [] : [console])];
}

/**
 * What is wrong with settings, in plain language: empty when they can be used, by the worker that
 * alerts under them and by the api that shows them.
 */
export function checkSettings(settings: AlertSettings): string[] {
  const problems = [
    ...minutes(settings.stuckAfterMinutes, "stuckAfterMinutes"),
    ...minutes(settings.acknowledgementWithinMinutes, "acknowledgementWithinMinutes"),
  ];
  const console = webUrl(settings.consoleUrl);
  if (console === undefined) problems.push("consoleUrl must be an http or https address");
  else if (console.search !== "" || console.hash !== "") {
    problems.push("consoleUrl must not have a query or a fragment");
  }
  settings.channels.forEach((channel, index) => {
    const at = `channels[${index}]`;
    if (channel.endpoint !== undefined && !ENDPOINT.test(channel.endpoint)) {
      problems.push(
        `${at}: the endpoint is the name of an outbound endpoint of the connectors, such as alerts-mail`,
      );
    }
    if (channel.type === "email") {
      if (channel.to.length === 0) problems.push(`${at}: an email channel needs an address`);
      for (const address of channel.to) {
        if (!isEmail(address)) {
          problems.push(`${at}: ${JSON.stringify(address)} is not an email address`);
        }
      }
    } else {
      const url = webUrl(channel.url);
      if (url === undefined)
        problems.push(`${at}: the webhook URL is not an http or https address`);
      else if (url.protocol === "http:" && !LOOPBACK.has(url.hostname)) {
        problems.push(`${at}: the webhook URL must use https (http only to this machine)`);
      } else if (url.username !== "" || url.password !== "") {
        problems.push(
          `${at}: the webhook URL must not hold credentials; the secret signs requests`,
        );
      }
      if (channel.secret.length < 32) {
        problems.push(`${at}: the webhook secret must have at least 32 characters`);
      }
    }
  });
  return problems;
}
