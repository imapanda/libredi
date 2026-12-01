/**
 * Browser storage that never throws: private modes and locked-down browsers refuse it, and the
 * console must still work, only without remembering settings.
 */
type Area = "local" | "session";

function area(name: Area): Storage | undefined {
  try {
    return name === "local" ? globalThis.localStorage : globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

export function readSetting(key: string, from: Area = "local"): string | undefined {
  try {
    return area(from)?.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeSetting(key: string, value: string | undefined, to: Area = "local"): void {
  try {
    if (value === undefined) area(to)?.removeItem(key);
    else area(to)?.setItem(key, value);
  } catch {
    // Not remembered: acceptable.
  }
}
