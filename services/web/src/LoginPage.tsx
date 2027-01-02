import { ApiError } from "@libredi/api-client";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { BusyButton } from "./focus.tsx";
import { useI18n } from "./i18n/i18n.tsx";
import { LanguageSelect } from "./LanguageSelect.tsx";
import { LicenceFooter } from "./LicenceFooter.tsx";
import { useSession } from "./session.tsx";

/** The sign-in. `returned`: shown in place of the console, whose focus went with it. */
export function LoginPage({ returned = false }: { returned?: boolean }) {
  const { t } = useI18n();
  const { signIn, ended } = useSession();
  const id = useId();
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<"login.invalid" | "login.unreachable" | undefined>();
  const [pending, setPending] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (returned) heading.current?.focus();
  }, [returned]);
  useEffect(() => {
    document.title = t("app.pageTitle", { page: t("login.title") });
  }, [t]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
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
        <h2 id={`${id}-title`} ref={heading} tabIndex={-1}>
          {t("login.title")}
        </h2>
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
        <BusyButton type="submit" busy={pending}>
          {pending ? t("login.submitting") : t("login.submit")}
        </BusyButton>
        {error !== undefined && <p role="alert">{t(error)}</p>}
      </form>
      <LicenceFooter about={false} />
    </main>
  );
}
