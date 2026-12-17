import type { PlatformKind } from "@keel/contracts";

export type OnboardingMode = "create" | "import";

/**
 * Whether leaving the app must drop the local secrets of steps 1–3.
 *
 * Both mobile shells keep the flow when the app leaves the foreground: iOS
 * covers the window before the app-switcher snapshot, and Android holds
 * FLAG_SECURE while the preview or the onboarding pages are live and no
 * longer drops the preview entropy on background. Desktop still drops them.
 */
export function clearsOnBackground(kind: PlatformKind): boolean {
  return kind !== "ios" && kind !== "android";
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

/**
 * Going back from the mnemonic view cancels the preview. Backing out of the
 * confirmation page returns to the view with the preview still live.
 */
export function cancelsPreviewOnBack(
  step: number,
  mode: OnboardingMode | null,
  mnemonicSeen: boolean,
): boolean {
  return step === 2 && mode === "create" && !mnemonicSeen;
}
