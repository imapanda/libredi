import { Link } from "@tanstack/react-router";
import { useI18n } from "./i18n/i18n.tsx";
import { LIBREDI_SOURCE, SFTPGO_SOURCE, SFTPGO_VERSION } from "./licences.ts";

/**
 * The footer of every page, the sign-in page included: the attribution of SFTPGo and the links to
 * the source of SFTPGo and of Libredi, in view of every remote user (docs/sftp-gateway.md). Inside
 * the console it also links the About and licences page.
 */
export function LicenceFooter({ about }: { about: boolean }) {
  const { t } = useI18n();
  return (
    <footer className="app-footer">
      {/* The api and the emails of the alerts give UTC: the two are an hour or more apart. */}
      {about && (
        <p>{t("app.timeZone", { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}</p>
      )}
      <p>
        {t("licences.sftpgo.short")}{" "}
        <a href={SFTPGO_SOURCE}>{t("licences.sftpgo.source", { version: SFTPGO_VERSION })}</a>
        {" · "}
        <a href={LIBREDI_SOURCE}>{t("licences.libredi.source")}</a>
        {about && (
          <>
            {" · "}
            <Link to="/about">{t("nav.about")}</Link>
          </>
        )}
      </p>
    </footer>
  );
}
