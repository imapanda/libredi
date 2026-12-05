/** Roles, from the least to the most allowed. Each role may do what the roles before it may. */
export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** The environments a token may act on (#274). Test and production never share data. */
export const TOKEN_ENVIRONMENTS = ["test", "production"] as const;
export type TokenEnvironment = (typeof TOKEN_ENVIRONMENTS)[number];

/** A token without an explicit choice gets the least: test only. */
export const DEFAULT_TOKEN_ENVIRONMENTS: readonly TokenEnvironment[] = ["test"];

/** Whether `by` has every environment of `token`: what it takes to see or revoke it. */
export function coversEnvironments(
  by: { readonly environments: readonly TokenEnvironment[] },
  token: { readonly environments: readonly TokenEnvironment[] },
): boolean {
  return token.environments.every((environment) => by.environments.includes(environment));
}

export function roleAllows(granted: Role, required: Role): boolean {
  return ROLES.indexOf(granted) >= ROLES.indexOf(required);
}
