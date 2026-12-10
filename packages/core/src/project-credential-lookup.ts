/**
 * Leaf lookup registry for device-local project credentials (geocoding API
 * keys and secret environment variables). Kept free of imports from `geocoding`
 * or `store` so `geocoding.ts` and `project-credential-refs.ts` can both read
 * stored credentials without creating a module cycle.
 */

// Account names are stable persisted keys (OS keychain on Tauri, localStorage
// on the web): renaming one orphans every value a user already stored under it.
export function geocodingApiKeyAccount(providerId: string): string {
  return `project.geocoding.apiKey.${providerId}`;
}

export function environmentVariableAccount(key: string): string {
  return `project.env.${key}`;
}

export type ProjectCredentialLookup = (account: string) => string | undefined;

let projectCredentialLookup: ProjectCredentialLookup | null = null;

/** Install (or clear, with `null`) the source of stored project credentials. */
export function setProjectCredentialLookup(lookup: ProjectCredentialLookup | null): void {
  projectCredentialLookup = lookup;
}

/** The stored value for `account`, or `undefined` when none (or no lookup). */
export function lookupProjectCredential(account: string): string | undefined {
  const value = projectCredentialLookup?.(account);
  return value ? value : undefined;
}
