import type { MessageKey } from "./i18n/en.ts";
import { type Role, roleAllows } from "./session.tsx";

export interface NavItem {
  readonly to:
    | "/"
    | "/messages"
    | "/partners"
    | "/endpoints"
    | "/flows"
    | "/mappings"
    | "/alerts"
    | "/samples"
    | "/audit"
    | "/usage"
    | "/tokens";
  readonly label: MessageKey;
  /** Least role that sees the entry; the api enforces the same role on what the page calls. */
  readonly role: Role;
}

export const NAVIGATION: readonly NavItem[] = [
  { to: "/", label: "nav.dashboard", role: "viewer" },
  { to: "/messages", label: "nav.messages", role: "viewer" },
  { to: "/partners", label: "nav.partners", role: "viewer" },
  { to: "/endpoints", label: "nav.endpoints", role: "viewer" },
  { to: "/flows", label: "nav.flows", role: "viewer" },
  { to: "/mappings", label: "nav.mappings", role: "viewer" },
  { to: "/alerts", label: "nav.alerts", role: "viewer" },
  { to: "/samples", label: "nav.samples", role: "operator" },
  { to: "/audit", label: "nav.audit", role: "admin" },
  { to: "/usage", label: "nav.usage", role: "admin" },
  { to: "/tokens", label: "nav.tokens", role: "admin" },
];

export function navigationFor(role: Role): NavItem[] {
  return NAVIGATION.filter((item) => roleAllows(role, item.role));
}
