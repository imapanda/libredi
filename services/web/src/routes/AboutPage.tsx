import { useI18n } from "../i18n/i18n.tsx";
import {
  LIBREDI_LICENCE,
  LIBREDI_SOURCE,
  SFTPGO_LICENCE,
  SFTPGO_NOTICE,
  SFTPGO_SOURCE,
  SFTPGO_VERSION,
} from "../licences.ts";
import { PageHeading } from "../PageHeading.tsx";

/** About and licences: Libredi's licence and source, and SFTPGo's attribution and source. */
export function AboutPage() {
  const { t } = useI18n();
  return (
    <section>
      <PageHeading title="nav.about" />
      <h2>{t("licences.libredi.title")}</h2>
      <p>{t("licences.libredi.text")}</p>
      <ul>
        <li>
          <a href={LIBREDI_SOURCE}>{t("licences.libredi.source")}</a>
        </li>
        <li>
          <a href={LIBREDI_LICENCE}>{t("licences.libredi.licence")}</a>
        </li>
      </ul>
      <h2>{t("licences.sftpgo.title")}</h2>
      <p>{t("licences.sftpgo.text")}</p>
      <ul>
        <li>
          <a href={SFTPGO_SOURCE}>{t("licences.sftpgo.source", { version: SFTPGO_VERSION })}</a>
        </li>
        <li>
          <a href={SFTPGO_LICENCE}>{t("licences.sftpgo.licence")}</a>
        </li>
        <li>
          <a href={SFTPGO_NOTICE}>{t("licences.sftpgo.notice")}</a>
        </li>
      </ul>
    </section>
  );
}
