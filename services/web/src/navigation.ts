import type { MessageKey } from "./i18n/en.ts";
import { type Role, roleAllows } from "./session.tsx";

export interface NavItem {
  readonly to: "/" | "/tokens" | "/mappings";
  readonly label: MessageKey;
  /** Least role that sees the entry; the api enforces the same role on what the page calls. */
  readonly role: Role;
}

export const NAVIGATION: readonly NavItem[] = [
  { to: "/", label: "nav.dashboard", role: "viewer" },
  { to: "/mappings", label: "nav.mappings", role: "viewer" },
  { to: "/tokens", label: "nav.tokens", role: "admin" },
];

export function navigationFor(role: Role): NavItem[] {
  return NAVIGATION.filter((item) => roleAllows(role, item.role));
}
