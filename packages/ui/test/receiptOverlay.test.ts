import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { Message } from "@keel/contracts";

import {
  applyReceiptOverlay,
  forgetReceiptStatus,
  mergeMessages,
  mergeReceiptStatus,
  recordReceiptStatus,
  type ReceiptOverlay,
} from "../src/chats.ts";

const chatScreen = readFileSync(
  new URL("../src/ChatScreen.tsx", import.meta.url),
  "utf8",
);

function message(
  id: string,
  status: Message["status"],
  extra: Partial<Message> = {},
): Message {
  return {
    id,
    address: "kl1peer",
    direction: "out",
    status,
    sentAt: 1,
    ...extra,
  };
}

test("a receipt that arrives before its row survives the stale list snapshot", () => {
  let overlay: ReceiptOverlay = new Map();
  overlay = recordReceiptStatus(overlay, "m1", "delivered");

  // The row has not entered the screen yet; the overlay still holds the id.
  const empty: Message[] = [];
  assert.equal(applyReceiptOverlay(empty, overlay), empty);

  // The delayed message_list page still says sent; mergeMessages keeps its
  // existing contract, and the overlay paints the terminal receipt over it.
  const stalePage = [message("m1", "sent", { localSeq: 7 })];
  const merged = mergeMessages([], stalePage, { hasMore: true });
  assert.equal(merged[0]?.status, "sent");
  const painted = applyReceiptOverlay(merged, overlay);
  assert.equal(painted[0]?.status, "delivered");

  // A later stale refresh cannot pull the row back to sent either.
  const afterStaleRefresh = applyReceiptOverlay(
    mergeMessages(painted, stalePage, { hasMore: true }),
    overlay,
  );
  assert.equal(afterStaleRefresh[0]?.status, "delivered");
});

test("delivered and expired are terminal while sent upgrades to delivered", () => {
  assert.equal(mergeReceiptStatus("sent", "delivered"), "delivered");
  assert.equal(mergeReceiptStatus("sending", "delivered"), "delivered");
  assert.equal(mergeReceiptStatus("delivered", "sent"), "delivered");
  assert.equal(mergeReceiptStatus("delivered", "failed"), "delivered");
  assert.equal(mergeReceiptStatus("expired", "sent"), "expired");
  assert.equal(mergeReceiptStatus("expired", "delivered"), "expired");
  assert.equal(mergeReceiptStatus("sent", "failed"), "failed");
  assert.equal(mergeReceiptStatus("failed", "delivered"), "delivered");

  const delivered = recordReceiptStatus(new Map(), "m1", "delivered");
  assert.equal(
    applyReceiptOverlay([message("m1", "sent")], delivered)[0]?.status,
    "delivered",
  );
  const expired = recordReceiptStatus(new Map(), "m2", "expired");
  assert.equal(
    applyReceiptOverlay([message("m2", "sent")], expired)[0]?.status,
    "expired",
  );
});

test("concurrent receipts keep the first terminal status", () => {
  let deliveredFirst: ReceiptOverlay = new Map();
  deliveredFirst = recordReceiptStatus(deliveredFirst, "m1", "delivered");
  deliveredFirst = recordReceiptStatus(deliveredFirst, "m1", "expired");
  deliveredFirst = recordReceiptStatus(deliveredFirst, "m1", "failed");
  assert.equal(deliveredFirst.get("m1"), "delivered");

  let expiredFirst: ReceiptOverlay = new Map();
  expiredFirst = recordReceiptStatus(expiredFirst, "m2", "expired");
  expiredFirst = recordReceiptStatus(expiredFirst, "m2", "delivered");
  assert.equal(expiredFirst.get("m2"), "expired");

  let failedThenDelivered: ReceiptOverlay = new Map();
  failedThenDelivered = recordReceiptStatus(
    failedThenDelivered,
    "m3",
    "failed",
  );
  failedThenDelivered = recordReceiptStatus(
    failedThenDelivered,
    "m3",
    "delivered",
  );
  assert.equal(failedThenDelivered.get("m3"), "delivered");
});

test("the overlay stores only id and status and does not touch other conversations", () => {
  const overlay = recordReceiptStatus(new Map(), "m1", "delivered");
  assert.deepEqual([...overlay.entries()], [["m1", "delivered"]]);
  assert.equal(
    [...overlay.values()].every((value) => typeof value === "string"),
    true,
  );

  const own = message("m1", "sent", { address: "kl1own", localSeq: 3 });
  const other = message("m2", "sent", { address: "kl1other", localSeq: 4 });
  const painted = applyReceiptOverlay([own, other], overlay);
  assert.deepEqual(painted[0], { ...own, status: "delivered" });
  assert.equal(painted[1], other);
});

test("overlay updates are immutable and unchanged inputs keep identity", () => {
  const overlay = recordReceiptStatus(new Map(), "m1", "delivered");
  const snapshot = new Map(overlay);

  assert.equal(recordReceiptStatus(overlay, "m1", "delivered"), overlay);
  assert.equal(recordReceiptStatus(overlay, "m1", "failed"), overlay);
  assert.equal(forgetReceiptStatus(overlay, "missing"), overlay);
  assert.equal(recordReceiptStatus(overlay, "", "delivered"), overlay);

  const rows = [message("m2", "sent")];
  assert.equal(applyReceiptOverlay(rows, overlay), rows);

  const forgotten = forgetReceiptStatus(overlay, "m1");
  assert.equal(forgotten.has("m1"), false);
  assert.deepEqual(overlay, snapshot);
});

test("clearing a failed overlay on retry lets the fresh sent row show", () => {
  let overlay = recordReceiptStatus(new Map(), "m1", "failed");
  assert.equal(
    applyReceiptOverlay([message("m1", "sent")], overlay)[0]?.status,
    "failed",
  );
  overlay = forgetReceiptStatus(overlay, "m1");
  assert.equal(
    applyReceiptOverlay([message("m1", "sent")], overlay)[0]?.status,
    "sent",
  );
});

test("ChatScreen applies the overlay through applyMessages and guards refresh races", () => {
  assert.match(
    chatScreen,
    /const receiptOverlayRef = useRef<ReceiptOverlay>\(new Map\(\)\);/,
  );
  const applyStart = chatScreen.indexOf("const applyMessages = useCallback");
  const applyEnd = chatScreen.indexOf("const refreshMessages = useCallback");
  assert.ok(applyStart > 0 && applyEnd > applyStart);
  const apply = chatScreen.slice(applyStart, applyEnd);
  assert.match(
    apply,
    /const next = applyReceiptOverlay\(incoming, receiptOverlayRef\.current\);/,
  );
  assert.match(apply, /setMessages\(next\);/);

  const refreshStart = applyEnd;
  const refreshEnd = chatScreen.indexOf(
    "refreshMessagesRef.current = () =>",
    refreshStart,
  );
  assert.ok(refreshEnd > refreshStart);
  const refresh = chatScreen.slice(refreshStart, refreshEnd);
  assert.match(refresh, /const refreshSeq = \(refreshSeqRef\.current \+= 1\);/);
  assert.match(refresh, /const runAddress = address;/);
  const listAt = refresh.indexOf("const page = await core.messageList(");
  const seqGuardAt = refresh.indexOf(
    "refreshSeq !== refreshSeqRef.current",
    listAt,
  );
  const applyAt = refresh.indexOf("applyMessages(next)", seqGuardAt);
  assert.ok(listAt >= 0 && seqGuardAt > listAt && applyAt > seqGuardAt);
  assert.match(refresh, /addressRef\.current !== runAddress/);
  assert.match(
    refresh,
    /if \(initial \|\| phaseRef\.current === "loading"\) \{\s*setPhase\("ready"\);\s*\}/,
  );
});

test("ChatScreen records early receipts and debounces a list refresh", () => {
  const start = chatScreen.indexOf(
    'core.subscribeUiEvent("receipt-updated"',
  );
  assert.ok(start > 0);
  const end = chatScreen.indexOf(
    'core.subscribeUiEvent("relation-updated"',
    start,
  );
  assert.ok(end > start);
  const handler = chatScreen.slice(start, end);
  assert.match(
    handler,
    /const overlay = recordReceiptStatus\(\s*previous,\s*payload\.messageId,\s*status,\s*\);/,
  );
  assert.match(handler, /receiptOverlayRef\.current = overlay;/);
  assert.match(handler, /const next = applyReceiptOverlay\(current, overlay\);/);
  assert.match(handler, /if \(next !== current\) \{\s*applyMessages\(next\);\s*\}/);
  assert.match(
    handler,
    /!next\.some\(\(message\) => message\.id === payload\.messageId\)/,
  );
  assert.match(handler, /scheduleReceiptRefresh\(\);/);
  assert.doesNotMatch(handler, /\.\.\.payload/);

  const scheduleStart = chatScreen.indexOf(
    "const scheduleReceiptRefresh = useCallback",
  );
  const scheduleEnd = chatScreen.indexOf("const loadInitial = useCallback", scheduleStart);
  assert.ok(scheduleStart > 0 && scheduleEnd > scheduleStart);
  const schedule = chatScreen.slice(scheduleStart, scheduleEnd);
  assert.match(
    schedule,
    /receiptRefreshTimerRef\.current = setTimeout\(\(\) => \{[\s\S]*?void refreshMessages\(\);[\s\S]*?\}, RECEIPT_REFRESH_DEBOUNCE_MS\);/,
  );
});

test("ChatScreen clears receipt state on conversation switch, lock and unmount", () => {
  assert.match(
    chatScreen,
    /useEffect\(\(\) => \{\s*clearReceiptOverlay\(\);\s*\}, \[address, vaultInteractive, clearReceiptOverlay\]\);/,
  );
  for (const event of ["app-locked", "soft-locked"]) {
    assert.match(
      chatScreen,
      new RegExp(
        `core\\.subscribeUiEvent\\("${event}", \\(\\) => \\{\\s*stopActiveVoiceRef\\.current\\(\\);\\s*lockEpochRef\\.current \\+= 1;\\s*clearReceiptOverlay\\(\\);\\s*\\}\\)`,
      ),
    );
  }
  const clearStart = chatScreen.indexOf("const clearReceiptOverlay = useCallback");
  const clearEnd = chatScreen.indexOf(
    "const scheduleReceiptRefresh = useCallback",
    clearStart,
  );
  const clear = chatScreen.slice(clearStart, clearEnd);
  assert.match(clear, /receiptOverlayRef\.current = new Map\(\);/);
  assert.match(clear, /clearTimeout\(receiptRefreshTimerRef\.current\);/);
  assert.match(
    chatScreen,
    /mounted\.current = false;\s*clearPendingSend\(\);[\s\S]*?clearTimeout\(receiptRefreshTimerRef\.current\);[\s\S]*?receiptOverlayRef\.current = new Map\(\);/,
  );
  assert.match(
    chatScreen,
    /receiptOverlayRef\.current = forgetReceiptStatus\(receiptOverlayRef\.current, id\);/,
  );
});
