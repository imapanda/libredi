import { useId, useMemo } from "react";
import { useI18n } from "./i18n/i18n.tsx";
import { useMe } from "./session.tsx";
import { readSetting, writeSetting } from "./storage.ts";
import { mayDiscard } from "./unsaved.ts";

export const ENVIRONMENTS = ["test", "production"] as const;
export type EnvironmentKey = (typeof ENVIRONMENTS)[number];

/** Chooses the environment a configuration page shows. */
export function EnvironmentSelect({
  value,
  onChange,
}: {
  value: EnvironmentKey;
  onChange: (environment: EnvironmentKey) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  // Only the environments of the token: the api refuses the others (#274).
  const allowed = useAllowedEnvironments();
  return (
    <p>
      <label htmlFor={id}>{t("messages.environment")}</label>{" "}
      <select
        id={id}
        value={value}
        onChange={(event) => {
          // The form of a page belongs to its environment: it goes with it.
          if (!mayDiscard()) return;
          const environment = event.target.value as EnvironmentKey;
          rememberEnvironment(environment);
          onChange(environment);
        }}
      >
        {allowed.map((key) => (
          <option key={key} value={key}>
            {t(`environment.${key}`)}
          </option>
        ))}
      </select>
    </p>
  );
}

/** The environments of the signed-in token, in the usual order. */
export function useAllowedEnvironments(): EnvironmentKey[] {
  const mine = useMe().environments;
  return useMemo(() => ENVIRONMENTS.filter((key) => mine.includes(key)), [mine]);
}

const CHOSEN_KEY = "libredi.environment";

/** Keeps the environment chosen on a page for the next ones, in this tab. */
export function rememberEnvironment(environment: EnvironmentKey): void {
  writeSetting(CHOSEN_KEY, environment, "session");
}

/**
 * The environment a page starts on: the one last chosen in this tab (#689), so that a person who
 * looks at production is not brought back to test by the next page; else the one the page
 * prefers; always one the token has.
 */
export function useStartEnvironment(preferred: EnvironmentKey): EnvironmentKey {
  const allowed = useAllowedEnvironments();
  const chosen = readSetting(CHOSEN_KEY, "session");
  return (
    allowed.find((key) => key === chosen) ??
    allowed.find((key) => key === preferred) ??
    allowed[0] ??
    preferred
  );
}
