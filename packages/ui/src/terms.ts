import type { TermsAcceptRequest, TermsStatus } from "@keel/contracts";

/**
 * Terms acceptance model (compliance design §3–§4). Shapes come straight from
 * `@keel/contracts`, so the seam is the kernel command itself — no adapter.
 */

/** The injected write hook; the app root binds it to `core.termsAccept`. */
export type TermsAccept = (
  request: TermsAcceptRequest,
) => Promise<TermsStatus>;

/**
 * Whether the bundled terms block the app. A missing record is the upgrade
 * grandfather path and never gates on its own; only an older record does.
 */
function termsOutdated(
  currentVersion: number,
  acceptedVersion?: number,
): boolean {
  return acceptedVersion !== undefined && acceptedVersion < currentVersion;
}

/** The gate renders exactly when an existing record is behind the bundle. */
export function termsGateVisible(status?: TermsStatus): boolean {
  return (
    status !== undefined &&
    termsOutdated(status.currentVersion, status.acceptedVersion)
  );
}

/** The gate's only exits; a continue path would have to appear here first. */
export const TERMS_GATE_EXITS = ["accept", "exportDelete"] as const;

/** Consent state for the onboarding checkbox and its blocking gate. */
export interface ConsentState {
  accepted: boolean;
  busy: boolean;
  failed: boolean;
}

export const INITIAL_CONSENT: ConsentState = {
  accepted: false,
  busy: false,
  failed: false,
};

export type ConsentEvent = "start" | "ok" | "failed" | "reset";

/**
 * Drives the consent flow. `ok` only follows a successful injected write;
 * `failed` leaves the page blocked with its error, and `reset` unchecks.
 */
export function consentNext(
  state: ConsentState,
  event: ConsentEvent,
): ConsentState {
  switch (event) {
    case "start":
      return state.busy ? state : { accepted: false, busy: true, failed: false };
    case "ok":
      return { accepted: true, busy: false, failed: false };
    case "failed":
      return { accepted: false, busy: false, failed: true };
    case "reset":
      return INITIAL_CONSENT;
  }
}

/** Create/import may start only after a recorded acceptance. */
export function canEnterFlow(state: ConsentState): boolean {
  return state.accepted && !state.busy;
}

/**
 * The consent gate modal follows the consent state: once the record lands —
 * through the modal's own button or the checkbox underneath — the modal has
 * no reason to stay up, so it closes without a separate "not now" tap.
 */
export function gateOpenAfterConsent(
  gateOpen: boolean,
  accepted: boolean,
): boolean {
  return accepted ? false : gateOpen;
}

/**
 * Whether this installation already carries a current acceptance. Only a real
 * record counts, so the onboarding box may preset checked from this but never
 * from an unrecorded tap.
 */
export function termsAlreadyAccepted(status?: TermsStatus | null): boolean {
  return (
    status != null &&
    status.acceptedVersion !== undefined &&
    !termsGateVisible(status)
  );
}
