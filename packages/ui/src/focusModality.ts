// WebKit matches :focus-visible for script focus that follows a native tap
// (the iOS chrome replays button clicks over the bridge, with no pointer
// event of its own), so a sheet's initial focus would draw a keyboard ring
// on touch. Track the last input modality on <html>: pointer sessions keep
// the ring off, and the next key press brings it back.

const POINTER_CLASS = "keel-pointer-modality";

export function markPointerModality(doc: Document): void {
  doc.documentElement.classList.add(POINTER_CLASS);
}

function markKeyboardModality(doc: Document): void {
  doc.documentElement.classList.remove(POINTER_CLASS);
}

export function installFocusModality(doc: Document): () => void {
  const onPointer = () => markPointerModality(doc);
  const onKey = () => markKeyboardModality(doc);
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("touchstart", onPointer, {
    capture: true,
    passive: true,
  });
  doc.addEventListener("keydown", onKey, true);
  return () => {
    doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("touchstart", onPointer, true);
    doc.removeEventListener("keydown", onKey, true);
  };
}
