import { ApiError } from "@libredi/api-client";
import { type FormEvent, useEffect, useId, useState } from "react";
import { useI18n } from "./i18n/i18n.tsx";
import { LanguageSelect } from "./LanguageSelect.tsx";
import { LicenceFooter } from "./LicenceFooter.tsx";
import { useSession } from "./session.tsx";

export function LoginPage() {
  const { t } = useI18n();
  const { signIn, ended } = useSession();
  const id = useId();
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<"login.invalid" | "login.unreachable" | undefined>();
  const [pending, setPending] = useState(false);
  useEffect(() => {
    document.title = t("app.pageTitle", { page: t("login.title") });
  }, [t]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError(undefined);
    try {
      await signIn(token.trim(), remember);
    } catch (caught) {
      const refused =
        caught instanceof ApiError && (caught.status === 401 || caught.status === 403);
      setError(refused ? "login.invalid" : "login.unreachable");
      setPending(false);
    }
  };

  return (
    <main id="content" className="login">
      <h1>{t("app.name")}</h1>
      <LanguageSelect />
      <form onSubmit={submit} aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>{t("login.title")}</h2>
        {ended === "expired" && error === undefined && <p role="status">{t("login.expired")}</p>}
        <p id={`${id}-intro`}>{t("login.intro")}</p>
        <label htmlFor={`${id}-token`}>{t("login.token")}</label>
        <input
          id={`${id}-token`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          required
          aria-describedby={`${id}-intro`}
          aria-invalid={error === "login.invalid"}
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />
        <label className="inline">
          <input
            type="checkbox"
            checked={remember}
            aria-describedby={`${id}-remember-hint`}
            onChange={(event) => setRemember(event.target.checked)}
          />
          {t("login.remember")}
        </label>
        <p id={`${id}-remember-hint`} className="hint">
          {t("login.rememberHint")}
        </p>
        <button type="submit" aria-disabled={pending || undefined}>
          {pending ? t("login.submitting") : t("login.submit")}
        </button>
        {error !== undefined && <p role="alert">{t(error)}</p>}
      </form>
      <LicenceFooter about={false} />
    </main>
  );
}
