import { type ReactNode, useEffect, useRef } from "react";
import type { MessageKey } from "./i18n/en.ts";
import { useI18n } from "./i18n/i18n.tsx";

/**
 * The h1 of a page. It names the page in document.title, and takes the focus when the page
 * appears, so that a screen reader announces where a navigation led.
 */
export function PageHeading({ title, children }: { title: MessageKey; children?: ReactNode }) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const text = t(title);
  useEffect(() => {
    document.title = t("app.pageTitle", { page: text });
  }, [t, text]);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <h1 ref={heading} tabIndex={-1}>
      {children ?? text}
    </h1>
  );
}
