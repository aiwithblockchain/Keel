/**
 * The once-optional `VaultCoreClient` members the Android shell actually
 * implements. They are required on this shell: a missing optional member still
 * type-checks against the shared contract and only fails at the call site,
 * which shipped once (`networkProbe`).
 *
 * - Method members only: properties and constants never belong here.
 * - If shared UI makes one of these required (drops its `?`), remove it from
 *   this list in the same change.
 * - The check means "present and callable": `typeof x === "function"`.
 */
export const REQUIRED_CORE_MEMBERS = [
  "vaultEnableBiometric",
  "vaultDisableBiometric",
  "vaultUnlockBiometric",
  "vaultSecretPreviewBegin",
  "vaultSecretPreviewEnd",
  "clipboardMark",
  "clipboardClearIfUnchanged",
  "addressValidate",
  "whenUiEventsReady",
  "networkEnable",
  "networkProbe",
  "openExternal",
  "pushStatus",
  "pushSetEnabled",
  "blockAdd",
  "relationsSync",
  "membershipStatus",
  "membershipAppAccountToken",
  "membershipSubmitAppstore",
  "messagePeerGet",
] as const;

export type RequiredCoreMember = (typeof REQUIRED_CORE_MEMBERS)[number];

/**
 * Contract-optional members this shell deliberately leaves unimplemented, each
 * with a reason. Every `VaultCoreClient` optional must be classified in exactly
 * one of these two lists; the guard test fails on a new unclassified optional
 * (the `networkProbe` failure mode). Android implements all of them today, so
 * this list is empty.
 */
export const NOT_IMPLEMENTED_OPTIONAL_MEMBERS: readonly {
  name: string;
  reason: string;
}[] = [];

/** Fail closed: any missing or non-callable member aborts client creation. */
export function assertCoreMembers(client: object): void {
  const record = client as Record<string, unknown>;
  for (const name of REQUIRED_CORE_MEMBERS) {
    if (typeof record[name] !== "function") {
      throw new Error(`Android core is missing required member: ${name}`);
    }
  }
}
