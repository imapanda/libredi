import { useId, useMemo } from "react";
import { useI18n } from "./i18n/i18n.tsx";
import { useMe } from "./session.tsx";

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
        onChange={(event) => onChange(event.target.value as EnvironmentKey)}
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

/** The environment a page starts on: the one it prefers when the token has it, else the first. */
export function useStartEnvironment(preferred: EnvironmentKey): EnvironmentKey {
  const allowed = useAllowedEnvironments();
  return allowed.includes(preferred) ? preferred : (allowed[0] ?? preferred);
}
