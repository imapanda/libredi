import { useId } from "react";
import { useI18n } from "./i18n/i18n.tsx";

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
  return (
    <p>
      <label htmlFor={id}>{t("messages.environment")}</label>{" "}
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value as EnvironmentKey)}
      >
        {ENVIRONMENTS.map((key) => (
          <option key={key} value={key}>
            {t(`environment.${key}`)}
          </option>
        ))}
      </select>
    </p>
  );
}
