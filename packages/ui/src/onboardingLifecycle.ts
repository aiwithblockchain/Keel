import type { PlatformKind } from "@keel/contracts";

export type OnboardingMode = "create" | "import";

/**
 * Whether leaving the app must drop the local secrets of steps 1–3.
 *
 * iOS covers the window before the app-switcher snapshot, so the same step and
 * the same words survive a trip to another app. Android keeps dropping them:
 * FLAG_SECURE only covers the create preview, and the Android shell also drops
 * the preview entropy on background or screen lock. Revisit once that shell
 * keeps the preview, like iOS does now.
 */
export function clearsOnBackground(kind: PlatformKind): boolean {
  return kind !== "ios";
}

/**
 * Whether a preview that finishes while the page is hidden must be discarded
 * instead of shown. Only unguarded platforms defer it: the words would render
 * behind a hidden page and the preview is retired on return instead.
 */
export function defersPreviewResult(
  kind: PlatformKind,
  hidden: boolean,
): boolean {
  return clearsOnBackground(kind) && hidden;
}

/**
 * Leaving the flow on unmount (for example after a successful create) cancels
 * the preview. A hidden unmount cancels too: the flow is gone, so a preview
 * left behind would be an orphan nothing on screen can retire.
 */
export function cancelsPreviewOnUnmount(mode: OnboardingMode | null): boolean {
  return mode === "create";
}

/** Going back from the mnemonic step cancels the preview. */
export function cancelsPreviewOnBack(
  step: number,
  mode: OnboardingMode | null,
): boolean {
  return step === 2 && mode === "create";
}
