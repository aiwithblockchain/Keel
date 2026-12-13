import type { PickedImage, PickedImages } from "./media.ts";

/** At most nine images per pick; extra picks are dropped, not counted failed. */
export const MAX_PICK_IMAGES = 9;

export type ImagePickPlan =
  | { kind: "cancelled" }
  | { kind: "all-failed"; failed: number }
  | { kind: "preview"; image: PickedImage; failed: number; total: number }
  | {
      kind: "queue";
      images: PickedImage[];
      failed: number;
      total: number;
    };

/**
 * Decides what a multi-select result means before anything is enqueued.
 *
 * One image keeps the existing preview + Send flow; two or more bypass it and
 * are queued in selection order. `total` counts every image the user picked,
 * so the partial-failure copy can say "M of N".
 */
export function planPickedImages(result: PickedImages): ImagePickPlan {
  const picks = result.picks.slice(0, MAX_PICK_IMAGES);
  const failed = Math.max(0, result.failed);
  const total = picks.length + failed;
  if (picks.length === 0) {
    return failed > 0
      ? { kind: "all-failed", failed }
      : { kind: "cancelled" };
  }
  if (picks.length === 1) {
    return { kind: "preview", image: picks[0], failed, total };
  }
  return { kind: "queue", images: picks, failed, total };
}

/**
 * The composer keeps its text when the first image never reached the queue;
 * otherwise the caption moved with that image and the draft is cleared.
 */
export function newDraftAfterEnqueue(
  firstEnqueued: boolean,
  draft: string,
): string {
  return firstEnqueued ? "" : draft;
}
