import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MAX_PICK_IMAGES,
  newDraftAfterEnqueue,
  planPickedImages,
} from "../src/imagePick.ts";

function picked(index: number) {
  return {
    path: `pick-${index}.png`,
    previewPath: `preview-${index}.jpg`,
    mime: "image/png",
    width: 640,
    height: 480,
  };
}

test("cancel and all-failed are distinct, silent vs prompted", () => {
  assert.deepEqual(planPickedImages({ picks: [], failed: 0 }), {
    kind: "cancelled",
  });
  assert.deepEqual(planPickedImages({ picks: [], failed: 3 }), {
    kind: "all-failed",
    failed: 3,
  });
});

test("one image keeps the preview flow and still reports failures first", () => {
  assert.deepEqual(
    planPickedImages({ picks: [picked(1)], failed: 0 }),
    {
      kind: "preview",
      image: picked(1),
      failed: 0,
      total: 1,
    },
  );
  assert.deepEqual(
    planPickedImages({ picks: [picked(1)], failed: 2 }),
    {
      kind: "preview",
      image: picked(1),
      failed: 2,
      total: 3,
    },
  );
});

test("two or more images bypass the preview and keep selection order", () => {
  const plan = planPickedImages({
    picks: [picked(1), picked(2), picked(3)],
    failed: 1,
  });
  assert.equal(plan.kind, "queue");
  assert.deepEqual(
    plan.kind === "queue" ? plan.images.map((image) => image.path) : [],
    ["pick-1.png", "pick-2.png", "pick-3.png"],
  );
  assert.equal(plan.kind === "queue" ? plan.failed : -1, 1);
  assert.equal(plan.kind === "queue" ? plan.total : -1, 4);
});

test("picks beyond the ninth are dropped, never counted failed", () => {
  const picks = Array.from({ length: 12 }, (_value, index) => picked(index + 1));
  const plan = planPickedImages({ picks, failed: 0 });
  assert.equal(plan.kind, "queue");
  assert.equal(plan.kind === "queue" ? plan.images.length : -1, MAX_PICK_IMAGES);
  assert.equal(plan.kind === "queue" ? plan.failed : -1, 0);
});

test("picked filenames survive both preview and queue plans untouched", () => {
  const first = { ...picked(1), filename: "a photo.jpg" };
  const second = { ...picked(2), filename: "b.png" };
  const preview = planPickedImages({ picks: [first], failed: 0 });
  assert.equal(
    preview.kind === "preview" ? preview.image.filename : undefined,
    "a photo.jpg",
  );
  const queue = planPickedImages({ picks: [first, second], failed: 0 });
  assert.deepEqual(
    queue.kind === "queue" ? queue.images.map((image) => image.filename) : [],
    ["a photo.jpg", "b.png"],
  );
});

test("the composer keeps its text only when the first image failed", () => {
  assert.equal(newDraftAfterEnqueue(true, "hello"), "");
  assert.equal(newDraftAfterEnqueue(false, "hello"), "hello");
});

test("screen wiring: multi-pick, caption and bubble caption", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const chats = read("ChatScreen.tsx");
  assert.match(chats, /media\?\.pickImages/);
  assert.match(chats, /await session\.adoptImage\(plan\.image\)/);
  assert.match(chats, /planPickedImages\(result\)/);
  assert.match(chats, /newDraftAfterEnqueue\(!firstFailed, caption\)/);
  assert.match(chats, /t\.media\.pick\.allFailed/);
  assert.match(chats, /t\.media\.pick\.partial\(plan\.total, plan\.failed\)/);
  // The Attach sheet carries only the privacy note; the pick-max copy stays
  // for the Choose photos panel and must not be rendered there again.
  assert.doesNotMatch(chats, /t\.media\.pick\.max/);
  assert.match(chats, /sizeBytes: 0,\s*\n\s*\.\.\.\(caption \? \{ text: caption \} : \{\}\)/);
  const filenamePasses = chats.match(
    /\.\.\.\(image\.filename \? \{ filename: image\.filename \} : \{\}\)/g,
  );
  assert.equal(
    filenamePasses?.length,
    2,
    "both single and multi-pick enqueue paths pass the library filename",
  );
  const bubble = read("OutboxBubble.tsx");
  assert.match(
    bubble,
    /item\.kind === "image" && item\.text[\s\S]{0,120}body msg-caption/,
  );
  const queue = read("sendQueue.ts");
  assert.match(queue, /text\?: string;\s*\n\s*replyTo\?: string;\s*\n\s*\}\): OutboxItem \{/);
  assert.match(queue, /\.\.\.\(item\.text \? \{ text: item\.text \} : \{\}\)/);
  const i18n = read("i18n.ts");
  assert.match(i18n, /failed[^\n]*of[^\n]*images couldn't be read/);
  assert.match(i18n, /最多发送前 9 张/);
});

test("a second attach tap during the gate wait never starts a second picker", () => {
  const chats = readFileSync(
    new URL("../src/ChatScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(chats, /const chooseSourceInFlightRef = useRef\(false\)/);
  const choose = chats.slice(
    chats.indexOf("async function chooseSource"),
    chats.indexOf("function startDownload"),
  );
  assert.match(choose, /if \(chooseSourceInFlightRef\.current\) \{\s*return;\s*\}/);
  assert.ok(
    choose.indexOf("chooseSourceInFlightRef.current = true") <
      choose.indexOf("mediaGateAllows()"),
    "the in-flight guard is taken before the async gate",
  );
  assert.match(
    choose,
    /finally \{\s*chooseSourceInFlightRef\.current = false;/,
  );
  const phpicker = readFileSync(
    new URL(
      "../../../client/ios/src-tauri/src/media/phpicker.rs",
      import.meta.url,
    ),
    "utf8",
  );
  const guard = readFileSync(
    new URL(
      "../../../client/ios/src-tauri/src/media/picker_guard.rs",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(
    guard,
    /static PICKER_IN_FLIGHT: AtomicBool = AtomicBool::new\(false\);/,
  );
  assert.match(
    guard,
    /impl PickerInFlight \{[\s\S]*?fn acquire\(\) -> Result<Self, CommandError> \{[\s\S]*?compare_exchange\(false, true, Ordering::AcqRel, Ordering::Acquire\)[\s\S]*?\.map_err\(\|_\| crate::error::conflict\(\)\)/,
  );
  assert.match(
    guard,
    /impl Drop for PickerInFlight \{[\s\S]*?PICKER_IN_FLIGHT\.store\(false, Ordering::Release\);/,
  );
  assert.match(
    phpicker,
    /fn pick_image\(\)[\s\S]{0,200}PickerInFlight::acquire\(\)/,
  );
  assert.match(
    phpicker,
    /fn pick_images\([\s\S]{0,200}PickerInFlight::acquire\(\)/,
  );
  assert.equal((phpicker.match(/PickerInFlight::acquire\(\)/g) ?? []).length, 2);
});
