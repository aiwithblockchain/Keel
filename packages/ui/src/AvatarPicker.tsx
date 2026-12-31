import { useEffect, useRef, useState } from "react";

import {
  AVATAR_POOL_SIZE,
  AVATAR_SCENERY_START_ID,
  effectiveAvatarId,
} from "./avatar.ts";
import { AvatarImage } from "./AvatarImage.tsx";
import { avatarName } from "./avatarAssets.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";

type AvatarTab = "emoji" | "scenery";

const tabOf = (id: number): AvatarTab =>
  id < AVATAR_SCENERY_START_ID ? "emoji" : "scenery";

/**
 * Full-screen avatar picker. It is a pure view: `currentId` is a local pick
 * (null when nothing was picked), `kernelId` is the effective id the profile
 * carries, and `onPick` reports a tap or a shuffle. Done lets the caller save.
 *
 * Picking the item that the kernel derived is equivalent to moving the profile
 * from derived to an explicit set with the same id; product accepted this.
 */
export function AvatarPicker({
  t,
  currentId,
  kernelId,
  onPick,
  onDone,
  onClose,
}: {
  t: Strings;
  currentId: number | null;
  kernelId: number;
  onPick: (id: number) => void;
  onDone: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cellRefs = useRef(new Map<number, HTMLLabelElement>());
  // The pick when it is a usable id, the kernel's effective id otherwise.
  // In-pool ids therefore always have exactly one matching radio checked.
  const selectedId = effectiveAvatarId(currentId, kernelId);
  // Open on the checked item's tab so initial focus lands on it.
  const [tab, setTab] = useState<AvatarTab>(() => tabOf(selectedId));

  useDialogFocus(
    true,
    dialogRef,
    onClose,
    'input[name="avatar"]:checked',
  );

  // Opening, switching to the tab the pick lives on and Shuffle all bring the
  // current avatar into view; switching to the other tab has nothing to show.
  useEffect(() => {
    if (tabOf(selectedId) !== tab) {
      return;
    }
    const cell = cellRefs.current.get(selectedId);
    const grid = gridRef.current;
    if (!cell || !grid) {
      return;
    }
    requestAnimationFrame(() => {
      const gridBox = grid.getBoundingClientRect();
      const cellBox = cell.getBoundingClientRect();
      grid.scrollTop +=
        cellBox.top - gridBox.top - Math.max(0, (grid.clientHeight - cellBox.height) / 2);
    });
  }, [tab, selectedId]);

  // Shuffle stays on the UI side: the kernel only ever stores a picked id.
  function reroll(): void {
    if (AVATAR_POOL_SIZE <= 1) {
      return;
    }
    let next = Math.floor(Math.random() * AVATAR_POOL_SIZE);
    if (next === selectedId) {
      next = (next + 1) % AVATAR_POOL_SIZE;
    }
    setTab(tabOf(next));
    onPick(next);
  }

  const tabLabel = tab === "emoji" ? t.profile.emoji : t.profile.scenery;
  const ids = Array.from({ length: AVATAR_POOL_SIZE }, (_, id) => id);

  return (
    <div
      ref={dialogRef}
      className="sheet-wrap show"
      role="dialog"
      aria-modal="true"
      aria-label={t.profile.pickerTitle}
    >
      <div className="sheet avatar-picker">
        <div className="sheet-head">
          <h2>{t.profile.pickerTitle}</h2>
          <button
            className="icon-btn"
            type="button"
            data-native-close
            aria-label={t.close}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="avatar-tabs">
          <button
            className={`avatar-tab${tab === "emoji" ? " selected" : ""}`}
            type="button"
            aria-pressed={tab === "emoji"}
            onClick={() => setTab("emoji")}
          >
            {t.profile.emoji}
          </button>
          <button
            className={`avatar-tab${tab === "scenery" ? " selected" : ""}`}
            type="button"
            aria-pressed={tab === "scenery"}
            onClick={() => setTab("scenery")}
          >
            {t.profile.scenery}
          </button>
        </div>

        <p className="hint avatar-picker-hint">{t.profile.pickerHint}</p>

        <div
          ref={gridRef}
          className="avatar-grid"
          role="radiogroup"
          aria-label={tabLabel}
        >
          {ids.map((id) => {
            const block = id < AVATAR_SCENERY_START_ID ? "emoji" : "scenery";
            return (
              <label
                key={id}
                ref={(el) => {
                  if (el) {
                    cellRefs.current.set(id, el);
                  } else {
                    cellRefs.current.delete(id);
                  }
                }}
                className={`avatar-cell${
                  selectedId === id ? " selected" : ""
                }${block === tab ? "" : " avatar-cell-hidden"}`}
              >
                <input
                  className="avatar-radio"
                  type="radio"
                  name="avatar"
                  value={id}
                  checked={selectedId === id}
                  aria-label={avatarName(id) || `${t.profile.avatar} ${id + 1}`}
                  onChange={() => onPick(id)}
                />
                <AvatarImage
                  id={id}
                  width={96}
                  height={96}
                  loading="lazy"
                  decoding="async"
                />
              </label>
            );
          })}
        </div>

        <div className="avatar-picker-actions">
          <button className="secondary" type="button" onClick={reroll}>
            {t.profile.reroll}
          </button>
          <button className="primary" type="button" onClick={onDone}>
            {t.profile.done}
          </button>
        </div>
      </div>
    </div>
  );
}
