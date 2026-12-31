import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  displayAddress,
  peerDisplayName,
  peerDisplayTitle,
  peerTitle,
  peerTitleShowsAddress,
  shortAddress,
} from "../src/chats.ts";
import {
  initialTabsState,
  openChatPage,
  popPage,
  returnedToChatsRoot,
} from "../src/backRouter.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";

const WORDS =
  "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
    " ",
  );

const read = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

const chatsScreen = read("ChatsScreen.tsx");
const chatScreen = read("ChatScreen.tsx");
const actionSheet = read("ConversationActionSheet.tsx");
const contactPage = read("ContactPage.tsx");
const appTabs = read("AppTabs.tsx");

const ADDRESS = "kl1qtest0peer9x7k2m4p8s6v3n5t0w7r1y4u2c6f8j0l2n4q6s8";

function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `${start} exists`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `${end} follows ${start}`);
  return source.slice(from, to);
}

function listIdentity(row: {
  peerNote?: string;
  peerNickname?: string;
  address: string;
}): { title: string; addressLine: string } {
  return {
    title: peerDisplayTitle(row.peerNote, row.peerNickname, row.address),
    addressLine: peerTitleShowsAddress(
      row.peerNote,
      row.peerNickname,
      row.address,
    )
      ? shortAddress(row.address)
      : "",
  };
}

test("peerDisplayTitle prefers a trimmed note, then nickname, then short address", () => {
  assert.equal(peerDisplayTitle("  Backup contact  ", "Alice", ADDRESS), "Backup contact");
  assert.equal(peerDisplayTitle("   ", "  Alice  ", ADDRESS), "Alice");
  assert.equal(peerDisplayTitle("", "Alice", ADDRESS), "Alice");
  assert.equal(peerDisplayTitle(undefined, "Alice", ADDRESS), "Alice");
  assert.equal(peerDisplayTitle(undefined, "   ", ADDRESS), shortAddress(ADDRESS));
  assert.equal(peerDisplayTitle(undefined, undefined, ADDRESS), shortAddress(ADDRESS));
  assert.equal(peerDisplayTitle(" ", "", ADDRESS), shortAddress(ADDRESS));
  assert.equal(peerDisplayTitle("backup", undefined, ADDRESS), "backup");

  // The legacy peerTitle contract stays nickname → short address.
  assert.equal(peerTitle("Alice", ADDRESS), "Alice");
  assert.equal(peerTitle("  Alice  ", ADDRESS), "Alice");
  assert.equal(peerTitle(undefined, ADDRESS), shortAddress(ADDRESS));
  assert.equal(peerTitle("   ", ADDRESS), shortAddress(ADDRESS));
  assert.equal(peerTitle(undefined, "short"), "SHORT");
});

test("a note equal to the address or short address still counts as a note", () => {
  for (const note of [
    ADDRESS,
    displayAddress(ADDRESS),
    shortAddress(ADDRESS),
    ` ${shortAddress(ADDRESS)} `,
  ]) {
    assert.equal(peerDisplayTitle(note, "Alice", ADDRESS), note.trim());
    assert.equal(peerTitleShowsAddress(note, "Alice", ADDRESS), true);
    // A matching address-like nickname alone is still filtered as before.
    assert.equal(peerDisplayName(note, ADDRESS), null);
  }
  assert.equal(
    peerDisplayTitle(shortAddress(ADDRESS), undefined, ADDRESS),
    shortAddress(ADDRESS),
  );
  assert.equal(peerTitleShowsAddress(shortAddress(ADDRESS), undefined, ADDRESS), true);
});

test("address line shows for a note or valid nickname and hides only for the address fallback", () => {
  // Note source.
  assert.equal(peerTitleShowsAddress("Backup contact", undefined, ADDRESS), true);
  assert.equal(peerTitleShowsAddress("Backup contact", "Alice", ADDRESS), true);
  // Valid nickname source.
  assert.equal(peerTitleShowsAddress(undefined, "Alice", ADDRESS), true);
  assert.equal(peerTitleShowsAddress("   ", "Alice", ADDRESS), true);
  // Pure address fallback: no note and no usable nickname.
  assert.equal(peerTitleShowsAddress(undefined, undefined, ADDRESS), false);
  assert.equal(peerTitleShowsAddress("  ", "", ADDRESS), false);
  assert.equal(peerTitleShowsAddress("  ", "   ", ADDRESS), false);
  assert.equal(peerTitleShowsAddress(undefined, ADDRESS, ADDRESS), false);
  assert.equal(peerTitleShowsAddress(undefined, shortAddress(ADDRESS), ADDRESS), false);
});

test("saving and clearing a note updates the chat title and the returned-list title", async () => {
  const core = createDevCoreClient();
  await core.vaultImport({ words: WORDS, password: "devpass123" });
  const initial = (await core.conversationList()).conversations;
  const alice = initial.find((item) => item.peerNickname === "Alice");
  const bob = initial.find((item) => item.peerNickname === "Bob");
  const dave = initial.find(
    (item) => item.address !== alice?.address && item.peerNickname === undefined,
  );
  assert.ok(alice && bob && dave, "dev fixtures cover nickname and address rows");

  const before = listIdentity(alice);
  assert.equal(before.title, "Alice");
  assert.equal(before.addressLine, shortAddress(alice.address));
  assert.equal(listIdentity(dave).title, shortAddress(dave.address));
  assert.equal(listIdentity(dave).addressLine, "");

  // Chat-page save (the same request saveContactNote sends) updates the open
  // header at once through the stored profile snapshot.
  const saved = await core.contactNoteSet({
    peer: alice.address,
    note: "Backup contact",
  });
  assert.equal(saved.note, "Backup contact");
  const profileAfterSave = await core.peerProfileGet({ peer: alice.address });
  assert.equal(
    peerDisplayTitle(
      profileAfterSave.note,
      profileAfterSave.nickname,
      alice.address,
    ),
    "Backup contact",
  );

  // Back from the open chat to the Chats root: the shell's real transition
  // bumps readTick, and the list re-reads conversation_list with peerNote.
  const openTabs = openChatPage(initialTabsState(), alice.address, {
    relation: "accepted",
  });
  const backTabs = popPage(openTabs, "chats");
  assert.equal(returnedToChatsRoot(openTabs, backTabs), true);
  const returned = (await core.conversationList()).conversations;
  const returnedAlice = returned.find((item) => item.address === alice.address);
  assert.equal(returnedAlice?.peerNote, "Backup contact");
  assert.deepEqual(listIdentity(returnedAlice!), {
    title: "Backup contact",
    addressLine: shortAddress(alice.address),
  });
  assert.equal(
    returned.find((item) => item.address === bob.address)?.peerNote,
    undefined,
    "other rows keep their identity",
  );
  assert.equal(listIdentity(returned.find((item) => item.address === bob.address)!).title, "Bob");

  // A note equal to the short address is still a note in list rendering.
  const shortNote = shortAddress(alice.address);
  await core.contactNoteSet({ peer: alice.address, note: shortNote });
  const shortRow = (await core.conversationList()).conversations.find(
    (item) => item.address === alice.address,
  );
  assert.deepEqual(listIdentity(shortRow!), {
    title: shortNote,
    addressLine: shortNote,
  });

  // Clearing (note: null) reverts the open header and the refreshed list row.
  await core.contactNoteSet({ peer: alice.address, note: null });
  const profileAfterClear = await core.peerProfileGet({ peer: alice.address });
  assert.equal(profileAfterClear.note, undefined);
  assert.equal(
    peerDisplayTitle(
      profileAfterClear.note,
      profileAfterClear.nickname,
      alice.address,
    ),
    "Alice",
  );
  const cleared = (await core.conversationList()).conversations.find(
    (item) => item.address === alice.address,
  );
  assert.equal(cleared?.peerNote, undefined);
  assert.deepEqual(listIdentity(cleared!), {
    title: "Alice",
    addressLine: shortAddress(alice.address),
  });

  // A nickname-less peer returns to the bare short-address fallback on clear.
  await core.contactNoteSet({ peer: dave.address, note: "Neighbor" });
  const daveNote = (await core.conversationList()).conversations.find(
    (item) => item.address === dave.address,
  );
  assert.deepEqual(listIdentity(daveNote!), {
    title: "Neighbor",
    addressLine: shortAddress(dave.address),
  });
  await core.contactNoteSet({ peer: dave.address, note: null });
  const daveCleared = (await core.conversationList()).conversations.find(
    (item) => item.address === dave.address,
  );
  assert.equal(daveCleared?.peerNote, undefined);
  assert.deepEqual(listIdentity(daveCleared!), {
    title: shortAddress(dave.address),
    addressLine: "",
  });
});

test("chat header, dock identity, list rows and action sheet read the shared title source", () => {
  // ChatScreen header and dock identity use note → nickname → address; the
  // contact page overlay keeps receiving the nickname/address identity only.
  const header = slice(chatScreen, '<div className="chat-head">', "{notice ===");
  assert.match(
    header,
    /peerDisplayTitle\(\s*peerProfile\?\.note,\s*peerProfile\?\.nickname,\s*address,?\s*\)/,
  );
  const dock = slice(
    chatScreen,
    '<div className="dock-identity">',
    "</div>\n            <div\n              ref={headerMenuListRef}",
  );
  assert.match(
    dock,
    /peerDisplayTitle\(\s*peerProfile\?\.note,\s*peerProfile\?\.nickname,\s*address,?\s*\)/,
  );
  const contactProps = slice(chatScreen, "<ContactPage", "onSaveNote={saveContactNote}");
  assert.match(contactProps, /nickname: peerTitle\(peerProfile\.nickname, address\)/);
  assert.match(contactProps, /note: peerProfile\.note \?\? ""/);
  const saveContactNote = slice(
    chatScreen,
    "async function saveContactNote",
    "function handleReportBlocked",
  );
  assert.match(
    saveContactNote,
    /core\.contactNoteSet\(\{\s*peer: address,\s*note: note === "" \? null : note,\s*\}\)/,
  );
  assert.match(
    saveContactNote,
    /setPeerProfile\(\(current\) =>\s*current \? \{ \.\.\.current, note: response\.note \} : current,?\s*\)/,
  );
  // ContactPage's identity header stays nickname-only over its own note card.
  assert.match(contactPage, /peerDisplayName\(contact\.nickname, address\)/);
  assert.match(contactPage, /const displayName = nickname \?\? shortAddress\(address\);/);

  // ChatsScreen row title and address line share the helper; aria-label and
  // the visible row title use the same `title` value.
  const rowRender = slice(
    chatsScreen,
    "function renderConversationRow",
    "const showRequests",
  );
  assert.match(
    rowRender,
    /const title = peerDisplayTitle\(\s*conversation\.peerNote,\s*conversation\.peerNickname,\s*conversation\.address,?\s*\)/,
  );
  assert.match(
    rowRender,
    /const addressLine = peerTitleShowsAddress\(\s*conversation\.peerNote,\s*conversation\.peerNickname,\s*conversation\.address,?\s*\)/,
  );
  assert.match(rowRender, /const label = \[\s*title,\s*addressLine,/);
  assert.match(rowRender, /<span className="convo-name-text">\{title\}<\/span>/);

  // ConversationActionSheet identity mirrors the same priority.
  const identity = slice(actionSheet, "function sheetIdentity", "function ConversationSheetPreview");
  assert.match(
    identity,
    /name: peerDisplayTitle\(\s*conversation\.peerNote,\s*conversation\.peerNickname,\s*conversation\.address,?\s*\)/,
  );
  assert.match(
    identity,
    /address: peerTitleShowsAddress\(\s*conversation\.peerNote,\s*conversation\.peerNickname,\s*conversation\.address,?\s*\)/,
  );

  // The real refresh chain: returning to the Chats root bumps readTick and
  // the list re-reads conversation_list (which carries peerNote).
  const backEffect = slice(appTabs, "const previousTabs = useRef(tabs);", "previousTabs.current = tabs;");
  assert.match(
    backEffect,
    /if \(returnedToChatsRoot\(previousTabs\.current, tabs\)\) \{\s*setReadTick\(\(tick\) => tick \+ 1\);/,
  );
  const readTickEffect = slice(
    chatsScreen,
    "const lastRead = useRef(readTick);",
    "const lastSync = useRef(syncTick);",
  );
  assert.match(
    readTickEffect,
    /lastRead\.current = readTick;\s*if \(signedIn\.current\) \{\s*void refreshList\(\);/,
  );
  const runOnce = slice(chatsScreen, "const runOnce = useCallback", "const refreshList = useCallback");
  assert.match(runOnce, /const list = await core\.conversationList\(\);/);
  assert.match(runOnce, /setConversations\(shown\);/);
});
