/** Roles, from the least to the most allowed. Each role may do what the roles before it may. */
export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** Who may call a route: anyone, or a token with at least this role. */
export type Access = "public" | Role;

export function roleAllows(granted: Role, required: Role): boolean {
  return ROLES.indexOf(granted) >= ROLES.indexOf(required);
}
