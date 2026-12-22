import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

import type { PushState } from "@keel/contracts";

import {
  isChatsSurfaceReady,
  isPushWakeReadyPhase,
  nextPendingPushWake,
} from "../src/chats.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";
import { STRINGS } from "../src/i18n.ts";
import {
  PUSH_PROMPT_COOLDOWN_MS,
  PUSH_PROMPT_MAX_IGNORES,
  PUSH_PROMPT_STORAGE_KEY,
  acknowledgeWeakPrompt,
  beginForegroundSession,
  defaultPushPromptState,
  dismissStrongPrompt,
  dismissWeakPrompt,
  markWeakPromptShown,
  readPushPrompt,
  reconcileWeakPromptKind,
  recordStrongPromptDenied,
  recordStrongPromptShown,
  recordWeakPromptShown,
  resetPushPromptRuntimeSession,
  resetPushPromptState,
  resolveDeniedPushState,
  shouldShowStrongPrompt,
  shouldShowWeakPrompt,
  supportsPushControls,
  weakPromptAllowsRetry,
  weakPromptEnvironmentOpen,
  weakPromptShownThisSession,
  writePushPrompt,
  type PushPromptActionOutcome,
  type PushPromptController,
  type PushPromptState,
  type PushPromptStorage,
  type WeakPromptKind,
} from "../src/pushPrompt.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const NOW = 2_000_000_000_000;

class MemoryStorage implements PushPromptStorage {
  values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const undetermined: PushState = {
  enabled: true,
  permission: "undetermined",
  tokenAvailable: false,
};
const denied: PushState = {
  enabled: true,
  permission: "denied",
  tokenAvailable: false,
};
const granted: PushState = {
  enabled: true,
  permission: "granted",
  tokenAvailable: true,
};
const disabledPush: PushState = {
  enabled: false,
  permission: "granted",
  tokenAvailable: true,
};
const readyEnv = {
  unlocked: true,
  appActive: true,
  networkOpen: true,
  mainReady: true,
  storageClosed: false,
};

test("strong prompt shows once only after every interactive condition is met", () => {
  const initial = defaultPushPromptState();
  for (const key of [
    "unlocked",
    "appActive",
    "networkOpen",
    "mainReady",
  ] as const) {
    assert.equal(
      shouldShowStrongPrompt(undetermined, initial, {
        ...readyEnv,
        [key]: false,
      }),
      false,
      `waiting on ${key} must postpone the prompt`,
    );
  }
  assert.equal(
    shouldShowStrongPrompt(undetermined, initial, {
      ...readyEnv,
      storageClosed: true,
    }),
    false,
  );
  assert.equal(shouldShowStrongPrompt(denied, initial, readyEnv), false);
  assert.equal(shouldShowStrongPrompt(granted, initial, readyEnv), false);
  assert.equal(shouldShowStrongPrompt(disabledPush, initial, readyEnv), false);
  // Conditions are read-only: nothing is consumed before display.
  assert.deepEqual(initial, defaultPushPromptState());
  assert.equal(shouldShowStrongPrompt(undetermined, initial, readyEnv), true);

  const shown = recordStrongPromptShown(initial, NOW);
  assert.equal(shown.strongShown, true);
  assert.equal(shown.lastPromptAt, NOW);
  assert.equal(shouldShowStrongPrompt(undetermined, shown, readyEnv), false);
});

test("strong dismissal closes without core calls and counts one ignore + 7 days", () => {
  const shown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  const dismissed = dismissStrongPrompt(shown, NOW);
  assert.equal(dismissed.strongShown, true);
  assert.equal(dismissed.ignores, 1);
  assert.equal(dismissed.cooldownUntil, NOW + PUSH_PROMPT_COOLDOWN_MS);
  assert.equal(dismissed.lastPromptAt, NOW);
  // Weak prompts share the cooldown and stay hidden until it expires.
  assert.equal(
    shouldShowWeakPrompt(undetermined, dismissed, {
      sessionWeakShown: false,
      now: NOW + PUSH_PROMPT_COOLDOWN_MS - 1,
    }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(undetermined, dismissed, {
      sessionWeakShown: false,
      now: NOW + PUSH_PROMPT_COOLDOWN_MS,
    }),
    "undetermined",
  );
});

test("denial keeps enabled intent and starts 7-day cooldown without an ignore", () => {
  const shown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  const next = recordStrongPromptDenied(shown, NOW);
  assert.equal(next.strongShown, true);
  assert.equal(next.ignores, 0);
  assert.equal(next.cooldownUntil, NOW + PUSH_PROMPT_COOLDOWN_MS);
  // Denied weak prompt appears only after cooldown; iOS only opens Settings,
  // Android may retry once via push_set_enabled(true).
  assert.equal(
    shouldShowWeakPrompt(denied, next, { now: NOW, sessionWeakShown: false }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(denied, next, {
      now: NOW + PUSH_PROMPT_COOLDOWN_MS,
      sessionWeakShown: false,
    }),
    "denied",
  );
  assert.equal(weakPromptAllowsRetry("denied", "ios"), false);
  assert.equal(weakPromptAllowsRetry("denied", "macos"), false);
  assert.equal(weakPromptAllowsRetry("denied", "android"), true);
  assert.equal(weakPromptAllowsRetry("undetermined", "android"), false);
  assert.equal(weakPromptAllowsRetry(null, "android"), false);
});

test("weak prompt shares cooldown, session allowance and stops after two ignores", () => {
  beginForegroundSession();
  const shown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  assert.equal(
    shouldShowWeakPrompt(undetermined, shown, {
      now: NOW,
      sessionWeakShown: false,
    }),
    "undetermined",
  );
  // Missing strongShown blocks weak prompts; permission granted blocks too.
  assert.equal(
    shouldShowWeakPrompt(undetermined, defaultPushPromptState(), {
      now: NOW,
      sessionWeakShown: false,
    }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(granted, shown, {
      now: NOW,
      sessionWeakShown: false,
    }),
    null,
  );

  // Runtime session allowance: shown once, reset by foreground transition.
  beginForegroundSession();
  assert.equal(weakPromptShownThisSession(), false);
  markWeakPromptShown();
  assert.equal(weakPromptShownThisSession(), true);
  assert.equal(
    shouldShowWeakPrompt(undetermined, shown, { now: NOW }),
    null,
  );
  beginForegroundSession();
  assert.equal(weakPromptShownThisSession(), false);
  assert.equal(
    shouldShowWeakPrompt(undetermined, shown, { now: NOW }),
    "undetermined",
  );

  const afterShown = recordWeakPromptShown(shown, NOW);
  assert.equal(afterShown.lastPromptAt, NOW);
  const once = dismissWeakPrompt(afterShown, NOW);
  assert.equal(once.ignores, 1);
  assert.equal(once.cooldownUntil, NOW + PUSH_PROMPT_COOLDOWN_MS);
  assert.equal(
    shouldShowWeakPrompt(undetermined, once, {
      now: NOW + PUSH_PROMPT_COOLDOWN_MS,
      sessionWeakShown: false,
    }),
    "undetermined",
  );

  const twice = dismissWeakPrompt(once, NOW + PUSH_PROMPT_COOLDOWN_MS + 1);
  assert.equal(twice.ignores, PUSH_PROMPT_MAX_IGNORES);
  assert.equal(
    shouldShowWeakPrompt(undetermined, twice, {
      now: NOW + 365 * 24 * 60 * 60 * 1000,
      sessionWeakShown: false,
    }),
    null,
    "two ignores stop weak prompts permanently",
  );
  // A denied weak prompt uses the same rules.
  assert.equal(
    shouldShowWeakPrompt(denied, once, {
      now: NOW + PUSH_PROMPT_COOLDOWN_MS,
      sessionWeakShown: false,
    }),
    "denied",
  );
  // Storage failure closes every prompt.
  assert.equal(
    shouldShowWeakPrompt(undetermined, shown, {
      now: NOW,
      sessionWeakShown: false,
      storageClosed: true,
    }),
    null,
  );
});

test("Open Settings acknowledges a weak prompt for 7 days without adding ignores", () => {
  const shown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  const afterShown = recordWeakPromptShown(shown, NOW);
  const acknowledged = acknowledgeWeakPrompt(afterShown, NOW);
  assert.equal(acknowledged.ignores, afterShown.ignores);
  assert.equal(acknowledged.cooldownUntil, NOW + PUSH_PROMPT_COOLDOWN_MS);
  assert.equal(acknowledged.lastPromptAt, NOW);
  for (const offset of [0, 1, PUSH_PROMPT_COOLDOWN_MS - 1]) {
    assert.equal(
      shouldShowWeakPrompt(denied, acknowledged, {
        now: NOW + offset,
        sessionWeakShown: false,
      }),
      null,
      `acknowledged denied prompt stays quiet at +${offset}ms`,
    );
  }
  assert.equal(
    shouldShowWeakPrompt(denied, acknowledged, {
      now: NOW + PUSH_PROMPT_COOLDOWN_MS,
      sessionWeakShown: false,
    }),
    "denied",
  );
});

test("Chats surface readiness gates the strong prompt on ready/empty only", () => {
  for (const phase of ["session", "loading", "error", "ended"]) {
    assert.equal(
      isChatsSurfaceReady(true, phase),
      false,
      `phase ${phase} is not an interactive surface`,
    );
  }
  for (const phase of ["ready", "empty"]) {
    assert.equal(isChatsSurfaceReady(true, phase), true);
    assert.equal(
      isChatsSurfaceReady(false, phase),
      false,
      `inactive tab ${phase} is not a surface`,
    );
  }
  const chatsScreen = source("../src/ChatsScreen.tsx");
  assert.match(
    chatsScreen,
    /onSurfaceReady\?: \(ready: boolean\) => void;/,
  );
  assert.match(
    chatsScreen,
    /const surfaceReady = isChatsSurfaceReady\(surfaceActive === true, phase\);/,
  );
  assert.match(
    chatsScreen,
    /useEffect\(\(\) => \{\s*onSurfaceReadyRef\.current\?\.\(surfaceReady\);\s*\}, \[surfaceReady\]\);/,
  );
  assert.match(chatsScreen, /onSurfaceReadyRef\.current\?\.\(false\);/);
  const appTabs = source("../src/AppTabs.tsx");
  assert.match(
    appTabs,
    /const \[chatsSurfaceReady, setChatsSurfaceReady\] = useState\(false\);/,
  );
  assert.match(
    appTabs,
    /const mainSurfaceReady = chatsRootActive && chatsSurfaceReady;/,
  );
  assert.match(appTabs, /surfaceActive=\{chatsRootActive\}/);
  assert.match(appTabs, /onSurfaceReady=\{setChatsSurfaceReady\}/);
  const keel = source("../src/KeelApp.tsx");
  assert.match(keel, /mainSurfaceReady &&/);
});

test("showing a weak prompt starts cooldown across foreground resets without counting ignores", () => {
  beginForegroundSession();
  const strongShown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  const shownState = recordWeakPromptShown(strongShown, NOW);
  assert.equal(shownState.ignores, 0);
  assert.equal(shownState.cooldownUntil, NOW + PUSH_PROMPT_COOLDOWN_MS);
  // Switching away / backgrounding resets the session allowance, but the
  // persisted show cooldown prevents an immediate replay.
  beginForegroundSession();
  assert.equal(
    shouldShowWeakPrompt(undetermined, shownState, {
      now: NOW,
      sessionWeakShown: false,
    }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(undetermined, shownState, {
      now: NOW + PUSH_PROMPT_COOLDOWN_MS - 1,
      sessionWeakShown: false,
    }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(undetermined, shownState, {
      now: NOW + PUSH_PROMPT_COOLDOWN_MS,
      sessionWeakShown: false,
    }),
    "undetermined",
  );
  assert.equal(shownState.ignores, 0);
});

test("weak prompt environment gate blocks locked, background, hidden and closed-network states", () => {
  const open = {
    unlocked: true,
    networkOpen: true,
    appActive: true,
    pageVisible: true,
  };
  assert.equal(weakPromptEnvironmentOpen(open), true);
  for (const key of [
    "unlocked",
    "networkOpen",
    "appActive",
    "pageVisible",
  ] as const) {
    assert.equal(
      weakPromptEnvironmentOpen({ ...open, [key]: false }),
      false,
      `${key}=false closes the weak-prompt environment`,
    );
  }
});

test("prompt storage round-trips, resets, and fails closed on corruption/errors", () => {
  const storage = new MemoryStorage();
  const initial = readPushPrompt(storage);
  assert.equal(initial.closed, false);
  assert.deepEqual(initial.state, defaultPushPromptState());

  const saved: PushPromptState = {
    strongShown: true,
    ignores: 1,
    cooldownUntil: NOW + 7,
    lastPromptAt: NOW,
  };
  assert.equal(writePushPrompt(saved, storage), true);
  assert.equal(storage.getItem(PUSH_PROMPT_STORAGE_KEY) !== null, true);
  assert.deepEqual(readPushPrompt(storage), { state: saved, closed: false });

  // Reset clears persisted state and the runtime foreground allowance.
  beginForegroundSession();
  markWeakPromptShown();
  resetPushPromptState(storage);
  assert.equal(storage.getItem(PUSH_PROMPT_STORAGE_KEY), null);
  assert.equal(weakPromptShownThisSession(), false);
  assert.equal(readPushPrompt(storage).closed, false);

  // Malformed JSON and wrong shapes fail closed with safe defaults.
  for (const raw of [
    "{",
    "null",
    "[]",
    JSON.stringify({ strongShown: "yes" }),
    JSON.stringify({ strongShown: false, ignores: -1, cooldownUntil: 0 }),
    JSON.stringify({ strongShown: false, ignores: 1.5, cooldownUntil: 0 }),
    JSON.stringify({ strongShown: false, ignores: 0, cooldownUntil: "soon" }),
    JSON.stringify({
      strongShown: false,
      ignores: 0,
      cooldownUntil: 0,
      lastPromptAt: "yesterday",
    }),
  ]) {
    storage.setItem(PUSH_PROMPT_STORAGE_KEY, raw);
    const result = readPushPrompt(storage);
    assert.equal(result.closed, true, `corrupt record: ${raw}`);
    assert.deepEqual(result.state, defaultPushPromptState());
  }

  // Missing/read-only storage and write errors fail closed.
  assert.equal(readPushPrompt(null).closed, true);
  assert.equal(writePushPrompt(saved, null), false);
  const throwingRead: PushPromptStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {},
  };
  assert.equal(readPushPrompt(throwingRead).closed, true);
  const throwingWrite: PushPromptStorage = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.equal(writePushPrompt(saved, throwingWrite), false);
  resetPushPromptRuntimeSession();
});

test("capability detection requires both push commands", () => {
  const core = createDevCoreClient();
  assert.equal(supportsPushControls(core), true);
  assert.equal(supportsPushControls({ pushStatus: async () => undetermined }), false);
  assert.equal(supportsPushControls({ pushSetEnabled: async () => undetermined }), false);
  assert.equal(supportsPushControls({}), false);
  assert.equal(supportsPushControls(null), false);
  assert.equal(supportsPushControls("push"), false);
});

test("dev core defaults push on and simulates status/set_enabled without a system prompt", async () => {
  const core = createDevCoreClient();
  const init = await core.coreInit({ locale: "en", appVersion: "0.0.0" });
  assert.deepEqual(init.push, {
    enabled: true,
    permission: "undetermined",
    tokenAvailable: false,
  });
  assert.deepEqual(await core.pushStatus?.(), init.push);
  const enabled = await core.pushSetEnabled?.(true);
  assert.equal(enabled?.enabled, true);
  assert.equal(enabled?.permission, "granted");
  assert.equal(enabled?.tokenAvailable, true);
  const off = await core.pushSetEnabled?.(false);
  assert.equal(off?.enabled, false);
  assert.equal(off?.permission, "granted");
  assert.deepEqual(await core.coreInit({ locale: "en", appVersion: "0.0.0" }), {
    contractVersion: init.contractVersion,
    vault: await core.vaultStatus(),
    push: off,
  });
});

test("D31 copy is localized and privacy policy reflects default-on push", () => {
  const en = STRINGS.en;
  const zh = STRINGS["zh-Hans"];
  assert.equal(en.pushPrompt.strongTitle, "Get notified of new messages");
  assert.equal(
    en.pushPrompt.strongBody,
    "Keel only alerts you when a new message arrives. It never shows the message content or who sent it. You can turn notifications off anytime in Settings.",
  );
  assert.equal(en.pushPrompt.strongPrimary, "Turn on notifications");
  assert.equal(en.pushPrompt.weakTitleUndetermined, "Get notified of new messages");
  assert.notEqual(en.pushPrompt.strongTitle, en.pushPrompt.strongPrimary);
  assert.equal(en.pushPrompt.strongSecondary, "Not now");
  assert.equal(zh.pushPrompt.strongTitle, "开启通知，第一时间知道有新消息");
  assert.equal(
    zh.pushPrompt.strongBody,
    "Keel 只提示你收到新消息，不会显示消息内容或发送者；你可以随时在设置里关闭通知",
  );
  assert.equal(zh.pushPrompt.strongPrimary, "开启通知");
  assert.equal(zh.pushPrompt.strongSecondary, "暂不开启");
  assert.equal(
    en.pushPrompt.weakBodyDenied,
    "Notifications are off. Go to system settings to allow notifications.",
  );
  assert.equal(zh.pushPrompt.weakBodyDenied, "通知未开启，前往系统设置允许通知");
  assert.match(en.pushPrompt.weakOpenSettings, /Open Settings/);
  assert.match(zh.pushPrompt.weakOpenSettings, /前往设置/);
  // Every pushPrompt key exists and is non-empty in both locales with the
  // same key set. The old standalone notificationsPage keys are gone; the
  // permission center carries the system permission copy instead.
  assert.deepEqual(
    Object.keys(en.pushPrompt).sort(),
    Object.keys(zh.pushPrompt).sort(),
  );
  assert.ok(!("notificationsPage" in en.settings));
  assert.ok(!("notificationsPage" in zh.settings));
  for (const prompt of [en.pushPrompt, zh.pushPrompt]) {
    assert.ok(!("weakTitleAppOff" in prompt));
    assert.ok(!("weakBodyAppOff" in prompt));
  }
  for (const locale of ["en", "zh-Hans"] as const) {
    for (const value of Object.values(STRINGS[locale].pushPrompt)) {
      assert.ok(value.length > 0);
    }
  }
  const privacyEn = JSON.stringify(en.onboarding.docs.privacy);
  const privacyZh = JSON.stringify(zh.onboarding.docs.privacy);
  assert.match(privacyEn, /Push notifications are on by default/);
  assert.match(
    privacyEn,
    /push token and platform are sent to our own relay and used only to deliver generic alerts through Apple Push Notification service \(iOS\) or Google Firebase Cloud Messaging \(Android\)/,
  );
  assert.match(privacyEn, /never include message content or the sender/);
  assert.match(privacyEn, /turn notifications off anytime in Settings/);
  assert.doesNotMatch(privacyEn, /Push notifications are not currently enabled/);
  assert.doesNotMatch(privacyEn, /our own relay only to deliver generic alerts/);
  assert.match(privacyZh, /推送通知默认开启/);
  assert.match(
    privacyZh,
    /推送令牌与平台会发送到我们的自有中继，仅用于通过 Apple Push Notification service（iOS）或 Google Firebase Cloud Messaging（Android）投递通用提醒/,
  );
  assert.match(privacyZh, /不包含消息内容或发送者/);
  assert.match(privacyZh, /随时在设置中关闭通知/);
  assert.doesNotMatch(privacyZh, /当前未启用推送通知/);
  // Onboarding's data note uses the same accurate relay/push-service wording.
  assert.match(
    en.onboarding.dataNote,
    /your push token and platform are sent to our own relay and used only to deliver generic alerts through Apple Push Notification service \(iOS\) or Google Firebase Cloud Messaging \(Android\)/,
  );
  assert.match(
    zh.onboarding.dataNote,
    /允许通知后，你的推送令牌与平台会发送到我们的自有中继，仅用于通过 Apple Push Notification service（iOS）或 Google Firebase Cloud Messaging（Android）投递通用提醒/,
  );
  assert.match(en.onboarding.dataNote, /chat address, nickname, profile photo and message metadata/);
  assert.match(zh.onboarding.dataNote, /聊天地址、昵称、头像和消息元数据/);
});

test("KeelApp, Settings and ChatScreen wire push controls with capability gating", () => {
  const keel = source("../src/KeelApp.tsx");
  const settings = source("../src/SettingsScreen.tsx");
  const chat = source("../src/ChatScreen.tsx");
  const appTabs = source("../src/AppTabs.tsx");
  // Optional core methods gate the new UI everywhere.
  assert.match(keel, /const pushSupported = useMemo\(\(\) => supportsPushControls\(core\), \[core\]\)/);
  assert.match(keel, /typeof read !== "function" \|\| typeof write !== "function"/);
  // coreInit push is saved and refreshed on unlock / foreground.
  assert.match(keel, /pushStateRef\.current = response\.push;/);
  assert.match(keel, /setPushState\(response\.push\)/);
  assert.match(keel, /const read = core\.pushStatus;/);
  assert.match(keel, /const write = core\.pushSetEnabled;/);
  assert.match(keel, /beginForegroundSession\(\);/);
  assert.match(keel, /resetPromptForUninitialized\(\)/);
  assert.match(keel, /resetPushPromptState\(\)/);
  // PUSH_UNAVAILABLE falls back to the system request only after push_set_enabled.
  const fallbackStart = keel.indexOf("enabled === true &&");
  const fallbackEnd = keel.indexOf(
    "\n      return { ok: false, denied: false, code };\n    }\n  }, [applyPromptState, core, platform, pushSupported, refreshPushStatus]);",
    fallbackStart,
  );
  assert.ok(
    keel.indexOf("await write.call(core, enabled)") > 0 &&
      keel.indexOf("await write.call(core, enabled)") < fallbackStart,
  );
  assert.ok(fallbackStart > 0 && fallbackEnd > fallbackStart);
  const keelFallback = keel.slice(fallbackStart, fallbackEnd);
  assert.match(keelFallback, /enabled === true/);
  assert.match(
    keelFallback,
    /shouldFallbackNotificationRequest\(\s*\{ ok: false, denied: false, code \},\s*"notifications",\s*\)/,
  );
  assert.match(
    keelFallback,
    /try \{\s*requested = await platform\.requestPermission\("notifications"\);\s*\} catch \{\s*return \{ ok: false, denied: false, code \};\s*\}/,
  );
  assert.match(keelFallback, /const refreshed = await refreshPushStatus\(\);/);
  assert.match(keelFallback, /fallbackNotificationPermission\(requested, refreshed\)/);
  assert.match(keelFallback, /recordStrongPromptDenied\(promptStateRef\.current, Date\.now\(\)\)/);
  assert.match(keelFallback, /return \{ ok: true, denied: false, state \};/);
  assert.match(keelFallback, /return \{ ok: false, denied: true, code, state \};/);
  assert.match(
    keelFallback,
    /return \{\s*ok: false,\s*denied: false,\s*code: NOTIFICATION_PROMPT_DISMISSED,\s*\};/,
  );
  // Prompt entry points close silently on a cancelled system prompt.
  const strongStart = keel.indexOf("async function acceptStrongPrompt()");
  const strongEnd = keel.indexOf("\n  }", strongStart);
  assert.ok(strongStart > 0 && strongEnd > strongStart);
  const strongBlock = keel.slice(strongStart, strongEnd);
  assert.match(
    strongBlock,
    /outcome\.ok \|\|[\s\S]*?outcome\.denied \|\|[\s\S]*?outcome\.code === NOTIFICATION_PROMPT_DISMISSED[\s\S]*?\) \{\s*finishStrongPrompt\(\);/,
  );
  assert.match(strongBlock, /setStrongError\(t\.pushPrompt\.enableFailed\)/);
  const settingsWeakStart = settings.indexOf(
    "async function actOnWeakPush(kind: WeakPromptKind)",
  );
  const settingsWeakEnd = settings.indexOf("\n  }", settingsWeakStart);
  assert.ok(settingsWeakStart > 0 && settingsWeakEnd > settingsWeakStart);
  const settingsWeakBlock = settings.slice(settingsWeakStart, settingsWeakEnd);
  assert.match(
    settingsWeakBlock,
    /outcome\.ok \|\|[\s\S]*?outcome\.denied \|\|[\s\S]*?outcome\.code === NOTIFICATION_PROMPT_DISMISSED[\s\S]*?\) \{\s*setPushWeakKind\(null\);/,
  );
  assert.match(settingsWeakBlock, /setPushError\(t\.pushPrompt\.weakEnableFailed\)/);
  const chatWeakStart = chat.indexOf(
    "async function actOnWeakPush(kind: WeakPromptKind): Promise<void>",
  );
  const chatWeakEnd = chat.indexOf("function dismissWeakPush", chatWeakStart);
  assert.ok(chatWeakStart > 0 && chatWeakEnd > chatWeakStart);
  const chatWeakBlock = chat.slice(chatWeakStart, chatWeakEnd);
  assert.match(
    chatWeakBlock,
    /outcome\.ok \|\|[\s\S]*?outcome\.denied \|\|[\s\S]*?outcome\.code === NOTIFICATION_PROMPT_DISMISSED[\s\S]*?\) \{\s*setWeakPushKind\(null\);/,
  );
  assert.match(chatWeakBlock, /setWeakPushError\(t\.pushPrompt\.weakEnableFailed\)/);
  // Non-PUSH_UNAVAILABLE errors still fall through fail-closed.
  assert.match(
    keel.slice(fallbackEnd),
    /return \{ ok: false, denied: false, code \};/,
  );
  // Strong prompt conditions and actions.
  assert.match(keel, /shouldShowStrongPrompt\(pushState, pushPromptState,/);
  assert.match(keel, /recordStrongPromptShown\(promptStateRef\.current, Date\.now\(\)\)/);
  assert.match(keel, /recordStrongPromptDenied\(promptStateRef\.current, Date\.now\(\)\)/);
  assert.match(keel, /dismissStrongPromptState\(promptStateRef\.current, Date\.now\(\)\)/);
  assert.match(keel, /const outcome = await setPushEnabled\(true\);/);
  assert.doesNotMatch(keel, /requestNotificationPermission/);
  // Modal supports primary/secondary, backdrop and system back dismissal.
  assert.match(keel, /t\.pushPrompt\.strongTitle/);
  assert.match(keel, /t\.pushPrompt\.strongPrimary/);
  assert.match(keel, /t\.pushPrompt\.strongSecondary/);
  assert.match(keel, /event\.target === event\.currentTarget && !strongBusyRef\.current/);
  assert.match(keel, /platform\.subscribeBackButton\(\(\) => \{/);
  assert.match(keel, /disabled=\{strongBusy\}/);
  // Weak prompts share the central environment gate and start cooldown on show.
  const claimStart = keel.indexOf("const claimWeakPrompt = useCallback");
  const claimEnd = keel.indexOf("const dismissWeakPrompt", claimStart);
  assert.ok(claimStart > 0 && claimEnd > claimStart);
  const claimBlock = keel.slice(claimStart, claimEnd);
  assert.match(
    claimBlock,
    /weakPromptEnvironmentOpen\(weakPromptEnvRef\.current\)/,
  );
  assert.match(
    claimBlock,
    /recordWeakPromptShown\(promptStateRef\.current, Date\.now\(\)\)/,
  );
  assert.match(
    keel,
    /weakPromptEnvRef\.current = \{\s*unlocked: unlockedNow,\s*networkOpen: !networkFailed && !networkPermissionView\.dialogOpen,\s*appActive: appActiveState,\s*pageVisible,\s*\};/,
  );
  // Strong candidate requires loaded, non-pending terms and no blocking
  // network dialog; an open sheet closes (without ignore) on those blockers.
  const candidateStart = keel.indexOf("const strongPromptCandidate =");
  const candidateEnd = keel.indexOf("useEffect(() => {", candidateStart);
  assert.ok(candidateStart > 0 && candidateEnd > candidateStart);
  const candidateBlock = keel.slice(candidateStart, candidateEnd);
  assert.match(candidateBlock, /!networkPermissionView\.dialogOpen &&/);
  assert.match(
    candidateBlock,
    /termsRecord !== null &&\s*!termsGateVisible\(termsRecord\) &&/,
  );
  assert.match(
    keel,
    /strongOpen &&\s*\(vaultUi\.vault !== "unlocked" \|\|\s*vaultUi\.lock !== null \|\|\s*deleteGateBlocking \|\|\s*networkPermissionView\.dialogOpen \|\|\s*termsRecord === null \|\|\s*termsGateVisible\(termsRecord\)\)/,
  );
  // Settings reads push_status on the App permissions page entry/resume; the
  // D31 notification row is the only outbound request path and the rejected
  // in-app preference section is gone.
  assert.match(settings, /pushPrompt\?\.refresh/);
  assert.match(settings, /nextPush = await pushRefresh\(\)/);
  assert.match(settings, /platform\.subscribeAppState\(\(state\) => \{\s*if \(state === "active"\) \{\s*void read\(\);/);
  assert.match(
    settings,
    /pushPrompt\?\.supported === true && supportsPushControls\(core\)/,
  );
  assert.match(settings, /outcome = await pushPrompt\.setEnabled\(true\)/);
  assert.ok(!settings.includes("notificationPreferenceView"));
  assert.ok(!settings.includes("renderNotificationPreference"));
  assert.ok(!settings.includes("handlePreferenceToggle"));
  assert.ok(!settings.includes("openPreferenceSettings"));
  assert.ok(!settings.includes("togglePush"));
  assert.ok(!settings.includes("permission.pref"));
  assert.ok(!settings.includes("inAppSection"));
  assert.ok(!settings.includes("inAppOnly"));
  assert.ok(!settings.includes("pref-card"));
  assert.ok(!settings.includes("pref-section"));
  assert.ok(!settings.includes("pref-switch"));
  assert.match(settings, /openAppSettings\("notifications"\)/);
  assert.match(settings, /openAppSettings\("app"\)/);
  assert.match(settings, /useRef\(pushPrompt\?\.claimWeakPrompt\)/);
  assert.match(settings, /pushClaimWeakRef\.current\?\.\(\)/);
  assert.match(settings, /pushPrompt\?\.dismissWeakPrompt\(\)/);
  assert.match(settings, /onClick=\{\(\) => dismissWeakPush\(\)\}/);
  assert.match(
    settings,
    /async function openWeakPushSettings\(\): Promise<void> \{\s*if \(!\(await openPushSettings\(\)\)\) \{\s*return;\s*\}\s*pushPrompt\?\.acknowledgeWeakPrompt\(\);\s*setPushWeakKind\(null\);/,
  );
  assert.match(
    settings,
    /onClick=\{\(\) => void openWeakPushSettings\(\)\}/,
  );
  // The plain Open Settings helper never acknowledges a weak prompt/cooldown;
  // only the weak-ribbon wrapper does.
  const settingsOpenStart = settings.indexOf(
    "async function openPushSettings(): Promise<boolean> {",
  );
  assert.ok(settingsOpenStart > 0);
  const settingsOpenEnd = settings.indexOf("\n  }", settingsOpenStart);
  assert.ok(settingsOpenEnd > settingsOpenStart);
  assert.ok(
    !settings
      .slice(settingsOpenStart, settingsOpenEnd)
      .includes("acknowledgeWeakPrompt"),
  );
  assert.ok(!settings.includes("openPreferenceSettings"));
  assert.match(
    settings,
    /\{pushError \? \(\s*<p className="lock-error" role="alert">\s*\{pushError\}\s*<\/p>\s*\) : null\}/,
  );
  // App permissions notification row: push capability -> D31 gate; only a
  // shell without push controls falls back to platform.requestPermission.
  const settingsRowStart = settings.indexOf(
    "async function handlePermissionRow(row: PermissionCenterRow): Promise<void> {",
  );
  const settingsRowEnd = settings.indexOf(
    "function renderPermissionRow(row: PermissionCenterRow)",
    settingsRowStart,
  );
  assert.ok(settingsRowStart > 0 && settingsRowEnd > settingsRowStart);
  const settingsRow = settings.slice(settingsRowStart, settingsRowEnd);
  assert.match(settingsRow, /if \(decision\.type === "d31-request"\)/);
  assert.match(settingsRow, /pushPrompt\.setEnabled\(true\)/);
  const settingsD31Start = settingsRow.indexOf(
    'if (decision.type === "d31-request")',
  );
  const settingsD31End = settingsRow.indexOf(
    'if (decision.type === "request")',
    settingsD31Start,
  );
  assert.ok(settingsD31Start > 0 && settingsD31End > settingsD31Start);
  const settingsD31 = settingsRow.slice(settingsD31Start, settingsD31End);
  assert.match(settingsD31, /outcome\.code === NOTIFICATION_PROMPT_DISMISSED/);
  assert.match(settingsD31, /t\.permission\.banner\.cancelled/);
  assert.ok(!settingsD31.includes("requestPermission"));
  assert.ok(!settingsD31.includes("shouldFallbackNotificationRequest"));
  assert.ok(!settings.includes("shouldFallbackNotificationRequest"));
  assert.match(settingsRow, /platform\.requestPermission\(decision\.kind\)/);
  assert.match(settingsRow, /setPermissionError\(t\.settings\.actionFailed\)/);
  assert.ok(!settingsRow.includes("requestNotificationPermission"));
  assert.ok(!settings.includes("requestNotificationPermission"));
  assert.match(settings, /pushControlsSupported: pushSupported/);
  assert.match(settings, /permissionRowDecision\(row\)/);
  // ChatScreen claims the weak prompt after accepted send and new inbound.
  assert.match(chat, /controller\.claimWeakPrompt\(\)/);
  assert.match(chat, /subscribeOutboxAccepted\(address, \(\) => \{[\s\S]*?requestWeakPush\(\);/);
  assert.match(chat, /message-received[\s\S]*?requestWeakPush\(\);/);
  assert.match(chat, /className="notice push-prompt-inline"/);
  assert.match(
    chat,
    /function dismissWeakPush\(\): void \{\s*pushPromptRef\.current\?\.dismissWeakPrompt\(\);/,
  );
  assert.match(chat, /onClick=\{\(\) => dismissWeakPush\(\)\}/);
  assert.match(
    chat,
    /async function openWeakPushSettings\(\): Promise<void> \{\s*if \(!\(await openPushSettingsForChat\(\)\)\) \{\s*return;\s*\}\s*pushPromptRef\.current\?\.acknowledgeWeakPrompt\(\);\s*setWeakPushKind\(null\);/,
  );
  assert.match(
    chat,
    /async function openPushSettingsForChat\(\): Promise<boolean> \{[\s\S]*?return opened;/,
  );
  // Failed Open Settings keeps the weak banner open so the error is visible.
  assert.match(
    chat,
    /\{weakPushError \? \(\s*<p className="lock-error" role="alert">\s*\{weakPushError\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    chat,
    /onClick=\{\(\) => void openWeakPushSettings\(\)\}/,
  );
  assert.match(
    keel,
    /dismissWeakPromptState\(promptStateRef\.current, Date\.now\(\)\)/,
  );
  assert.match(
    keel,
    /acknowledgeWeakPromptState\(promptStateRef\.current, Date\.now\(\)\)/,
  );
  // AppTabs only reports Chats root as the strong-prompt surface and passes
  // the controller to Settings/Chat; hidden tabs are gated by active.
  assert.match(appTabs, /tabs\.active === "chats" &&\s*atTabRoot\(tabs\) &&\s*!lockFailed &&\s*accountEntry === null/);
  assert.match(appTabs, /pushPrompt=\{pushPrompt\}/);
  assert.match(appTabs, /active=\{tabs\.active === tab\}/);
  assert.match(appTabs, /surfaceActive=\{surfaceActive\}/);
  assert.match(appTabs, /surfaceActive=\{chatsRootActive\}/);
  assert.match(appTabs, /onSurfaceReady=\{setChatsSurfaceReady\}/);
});


test("push-wake stays ChatsScreen-only and a pending wake refreshes once after ready", () => {
  // Pending-wake state machine: windows before ready remember the wake, and
  // logout/ended/unmount clear it instead of refreshing.
  assert.equal(
    nextPendingPushWake({
      pending: false,
      phase: "loading",
      mounted: true,
      signedIn: true,
      ended: false,
    }),
    "none",
  );
  for (const phase of ["session", "loading", "error", "ended"]) {
    assert.equal(
      nextPendingPushWake({
        pending: true,
        phase,
        mounted: true,
        signedIn: true,
        ended: false,
      }),
      "wait",
      `phase ${phase} waits for ready/empty`,
    );
  }
  for (const phase of ["ready", "empty"]) {
    assert.equal(
      nextPendingPushWake({
        pending: true,
        phase,
        mounted: true,
        signedIn: true,
        ended: false,
      }),
      "refresh",
      `phase ${phase} flushes immediately`,
    );
  }
  for (const blocking of [
    { mounted: false, signedIn: true, ended: false },
    { mounted: true, signedIn: false, ended: false },
    { mounted: true, signedIn: true, ended: true },
  ]) {
    assert.equal(
      nextPendingPushWake({
        pending: true,
        phase: "ready",
        ...blocking,
      }),
      "clear",
    );
  }

  const chatsScreen = source("../src/ChatsScreen.tsx");
  const wakeStart = chatsScreen.indexOf('core.subscribeUiEvent("push-wake", () => {');
  assert.ok(wakeStart >= 0);
  const wakeEnd = chatsScreen.indexOf("}),", wakeStart);
  const wakeHandler = chatsScreen.slice(wakeStart, wakeEnd);
  assert.match(
    wakeHandler,
    /if \(!isPushWakeReadyPhase\(phaseRef\.current\)\) \{\s*pendingWakeRef\.current = true;\s*return;\s*\}/,
  );
  assert.match(wakeHandler, /runWakeRefresh\(\);/);
  // The pending flush is keyed to ready, consumes the flag once and only
  // refreshes the list; it never reruns the first-screen bootstrap.
  assert.match(
    chatsScreen,
    /const next = nextPendingPushWake\(\{\s*pending: pendingWakeRef\.current,\s*phase,\s*mounted: mounted\.current,\s*signedIn: signedIn\.current,\s*ended: isSessionInvalidated\(\),\s*\}\);/,
  );
  assert.match(
    chatsScreen,
    /if \(next !== "refresh"\) \{\s*return;\s*\}\s*pendingWakeRef\.current = false;\s*runWakeRefresh\(\);/,
  );
  const runWakeStart = chatsScreen.indexOf("const runWakeRefresh = useCallback");
  const runWakeEnd = chatsScreen.indexOf("}, [mounted, refreshList]);", runWakeStart);
  const runWake = chatsScreen.slice(runWakeStart, runWakeEnd);
  assert.match(runWake, /void refreshList\(\)\.finally/);
  assert.ok(!runWake.includes("bootstrap"));
  // Unmount, logout and terminal/AUTH_FAILED clear the pending replay.
  assert.match(
    chatsScreen,
    /mounted\.current = false;\s*retryingRef\.current = false;\s*pendingWakeRef\.current = false;/,
  );
  assert.match(
    chatsScreen,
    /if \(!payload\.loggedIn\) \{[\s\S]{0,500}?pendingWakeRef\.current = false;/,
  );
  assert.match(
    chatsScreen,
    /if \(code === "AUTH_FAILED"\) \{[\s\S]{0,400}?pendingWakeRef\.current = false;/,
  );
  // Only ChatsScreen subscribes to push-wake across the shared UI sources;
  // the D31 prompt/Settings/KeelApp code only uses coreInit.push, pushStatus
  // and the app-state/lifecycle refreshes.
  const srcDir = new URL("../src/", import.meta.url);
  const subscribers: string[] = [];
  for (const file of readdirSync(srcDir, {
    recursive: true,
    encoding: "utf8",
  })) {
    if (!/\.(ts|tsx)$/.test(file)) {
      continue;
    }
    const text = readFileSync(new URL(file, srcDir), "utf8");
    if (/subscribeUiEvent\(\s*["']push-wake["']/.test(text)) {
      subscribers.push(file.replace(/\\/g, "/"));
    }
  }
  assert.deepEqual(subscribers, ["ChatsScreen.tsx"]);
  for (const name of [
    "pushPrompt.ts",
    "SettingsScreen.tsx",
    "KeelApp.tsx",
    "ChatScreen.tsx",
    "AppTabs.tsx",
  ]) {
    assert.ok(
      !source(`../src/${name}`).includes("push-wake"),
      `${name} must not observe push-wake`,
    );
  }
});


test("NOTIFICATION_DENIED re-reads authoritative state and never flips intent/token", async () => {
  const disabled: PushState = {
    enabled: false,
    permission: "undetermined",
    tokenAvailable: true,
  };
  // Disabled(false) + NOTIFICATION_DENIED keeps enabled=false and keeps the
  // current token flag when push_status is unavailable/fails.
  const disabledFallback = await resolveDeniedPushState({
    current: disabled,
    readStatus: null,
  });
  assert.equal(disabledFallback.authoritative, false);
  assert.deepEqual(disabledFallback.state, {
    enabled: false,
    permission: "denied",
    tokenAvailable: true,
  });

  const disabledFallbackOnError = await resolveDeniedPushState({
    current: disabled,
    readStatus: async () => {
      throw new Error("read failed");
    },
  });
  assert.equal(disabledFallbackOnError.authoritative, false);
  assert.deepEqual(disabledFallbackOnError.state, disabledFallback.state);

  // Unset/Enabled(true) keeps enabled=true on denial; tokenAvailable stays
  // whatever the current state holds (false for fresh install, true when an
  // OS token still exists for unregistration).
  for (const tokenAvailable of [false, true]) {
    const undecided: PushState = {
      enabled: true,
      permission: "undetermined",
      tokenAvailable,
    };
    const resolved = await resolveDeniedPushState({
      current: undecided,
      readStatus: undefined,
    });
    assert.equal(resolved.authoritative, false);
    assert.deepEqual(resolved.state, {
      enabled: true,
      permission: "denied",
      tokenAvailable,
    });
  }

  // When core.push_status succeeds, its returned PushState is written as-is
  // (including tokenAvailable and intent).
  const authoritative: PushState = {
    enabled: false,
    permission: "denied",
    tokenAvailable: true,
  };
  const reread = await resolveDeniedPushState({
    current: { enabled: true, permission: "undetermined", tokenAvailable: false },
    readStatus: async () => authoritative,
  });
  assert.equal(reread.authoritative, true);
  assert.deepEqual(reread.state, authoritative);

  // With no prior state available, fallback stays fail-closed and never
  // invents enabled=true from an attempted enable argument.
  const noCurrent = await resolveDeniedPushState({
    current: null,
    readStatus: null,
  });
  assert.equal(noCurrent.authoritative, false);
  assert.equal(noCurrent.state.enabled, false);
  assert.equal(noCurrent.state.permission, "denied");
  assert.equal(noCurrent.state.tokenAvailable, false);

  // A disabled push state never produces a weak prompt, even after cooldown.
  const promptState = recordStrongPromptShown(defaultPushPromptState(), NOW);
  assert.equal(
    shouldShowWeakPrompt(
      { ...authoritative, enabled: false },
      promptState,
      {
        now: NOW + PUSH_PROMPT_COOLDOWN_MS,
        sessionWeakShown: false,
      },
    ),
    null,
  );

  const keel = source("../src/KeelApp.tsx");
  const deniedStart = keel.indexOf('if (code === "NOTIFICATION_DENIED") {');
  const deniedEnd = keel.indexOf(
    'return { ok: false, denied: false, code };',
    deniedStart,
  );
  assert.ok(deniedStart > 0 && deniedEnd > deniedStart);
  const deniedBlock = keel.slice(deniedStart, deniedEnd);
  assert.match(deniedBlock, /resolveDeniedPushState\(\{/);
  assert.match(deniedBlock, /readStatus:\s*typeof read === "function" \? \(\) => read\.call\(core\) : null/);
  assert.match(deniedBlock, /pushStateRef\.current = next;/);
  assert.match(deniedBlock, /setPushState\(next\);/);
  assert.match(deniedBlock, /recordStrongPromptDenied\(promptStateRef\.current, Date\.now\(\)\)/);
  assert.ok(!keel.includes("observePushEnabled"));
  assert.doesNotMatch(deniedBlock, /enabled\s*\|\|\s*current\.enabled/);
  assert.doesNotMatch(deniedBlock, /tokenAvailable\s*:/);
  assert.ok(!keel.includes("push-wake"));
});


test("App permissions has no rejected in-app preference section", () => {
  const settings = source("../src/SettingsScreen.tsx");
  const css = source("../src/styles.css");
  const en = STRINGS.en;
  const zh = STRINGS["zh-Hans"];
  assert.match(
    settings,
    /const pushRefreshFailed = pushPrompt\?\.refreshFailed === true;/,
  );
  for (const banned of [
    "notificationPreferenceView",
    "renderNotificationPreference",
    "handlePreferenceToggle",
    "openPreferenceSettings",
    "togglePush",
    "permission.pref",
    "appPermissions.inAppSection",
    "appPermissions.inAppOnly",
    "pref-section",
    "pref-card",
    "pref-row",
    "pref-switch",
    "pref-visual",
  ]) {
    assert.ok(!settings.includes(banned), banned);
  }
  for (const value of [
    ...Object.values(en.permission),
    ...Object.values(zh.permission),
  ]) {
    if (typeof value === "string") {
      assert.doesNotMatch(value, /In-app preference|In-app only|应用内偏好|仅应用内/i);
    }
  }
  assert.ok(!/\.pref-/.test(css));
  assert.ok(!/\.perm-section-tag/.test(css));
  assert.ok(!/\.perm-pill/.test(css));
  assert.ok(!/\.perm-legend/.test(css));
  assert.ok(!/\.perm-section-head/.test(css));
  assert.ok(!/\.permission-footnote/.test(css));
  for (const banned of [
    "perm-legend",
    "permission-footnote",
    "perm-pill",
    "permissionStatusGlyph",
    "systemControlled",
    "systemManaged",
    "permission.hint",
    "permission.context",
    "appPermissions",
    "perm-section-head",
    "perm-section-title",
  ]) {
    assert.ok(!settings.includes(banned), banned);
  }
  for (const banned of [
    "footnote",
    "hint",
    "context",
    "network",
    "cellularData",
    "info",
  ] as const) {
    assert.ok(!(banned in en.permission), `en permission.${banned}`);
    assert.ok(!(banned in zh.permission), `zh permission.${banned}`);
  }
  for (const permission of [en.permission, zh.permission]) {
    assert.ok(!("systemManaged" in permission.status));
    assert.ok("noPermission" in permission.status);
  }
  assert.ok(!("appPermissions" in en.settings));
  assert.ok(!("appPermissions" in zh.settings));
});

test("D31 weak prompt actions meet 48px touch height and the sheet has no false drag handle", () => {
  const css = source("../src/styles.css");
  assert.match(
    css,
    /\.push-prompt-inline \.push-prompt-actions \.primary,\s*\.push-prompt-inline \.push-prompt-actions \.secondary \{[^}]*min-height: 48px;/,
  );
  assert.match(
    css,
    /\.push-prompt-inline \.push-prompt-actions \.ghost \{\s*min-height: 48px;/,
  );
  const keel = source("../src/KeelApp.tsx");
  const sheetStart = keel.indexOf('className="sheet sheet-dock push-prompt-sheet"');
  assert.ok(sheetStart > 0);
  const sheetEnd = keel.indexOf('id="keel-push-prompt-body"', sheetStart);
  assert.ok(sheetEnd > sheetStart);
  assert.ok(
    !keel.slice(sheetStart, sheetEnd).includes("sheet-handle"),
    "push strong sheet must not render a non-functional drag handle",
  );
});


test("empty Chats list receives push-wake refresh directly and pending wake flushes on empty", () => {
  assert.equal(isPushWakeReadyPhase("ready"), true);
  assert.equal(isPushWakeReadyPhase("empty"), true);
  for (const phase of ["session", "loading", "error", "ended"]) {
    assert.equal(isPushWakeReadyPhase(phase), false);
  }
  assert.equal(
    nextPendingPushWake({
      pending: true,
      phase: "empty",
      mounted: true,
      signedIn: true,
      ended: false,
    }),
    "refresh",
  );
  const chatsScreen = source("../src/ChatsScreen.tsx");
  const wakeStart = chatsScreen.indexOf('core.subscribeUiEvent("push-wake", () => {');
  assert.ok(wakeStart >= 0);
  const wakeEnd = chatsScreen.indexOf("}),", wakeStart);
  const wakeHandler = chatsScreen.slice(wakeStart, wakeEnd);
  assert.match(
    wakeHandler,
    /if \(!isPushWakeReadyPhase\(phaseRef\.current\)\) \{\s*pendingWakeRef\.current = true;\s*return;\s*\}\s*runWakeRefresh\(\);/,
  );
});

test("stale weak banner is cleared after a status refresh that no longer matches", () => {
  const granted: PushState = {
    enabled: true,
    permission: "granted",
    tokenAvailable: true,
  };
  const deniedPush: PushState = {
    enabled: true,
    permission: "denied",
    tokenAvailable: true,
  };
  const disabledDeniedPush: PushState = {
    enabled: false,
    permission: "denied",
    tokenAvailable: true,
  };
  // Permission became granted after returning from system settings: the old
  // denied/undetermined banner must disappear.
  assert.equal(reconcileWeakPromptKind("denied", null, granted), null);
  assert.equal(reconcileWeakPromptKind("undetermined", null, granted), null);
  // A disabled push no longer matches a denied banner.
  assert.equal(reconcileWeakPromptKind("denied", null, disabledDeniedPush), null);
  // Still-applicable banners remain when no new claim was consumed.
  assert.equal(reconcileWeakPromptKind("denied", null, deniedPush), "denied");
  // A fresh claim wins.
  assert.equal(
    reconcileWeakPromptKind("denied", "undetermined", undetermined),
    "undetermined",
  );
  const settings = source("../src/SettingsScreen.tsx");
  assert.match(
    settings,
    /const claimed = pushClaimWeakRef\.current\?\.\(\) \?\? null;\s*setPushWeakKind\(\(current\) =>\s*reconcileWeakPromptKind\(current, claimed, nextPush\),?\s*\);/,
  );
});

test("D44 late Allow/Deny converges weak prompt and clears stale operation error after refresh", async () => {
  const timeoutOutcome: PushPromptActionOutcome = {
    ok: false,
    denied: false,
    code: "INTERNAL",
  };
  let push: PushState = undetermined;
  let refreshFailed = false;
  const controller: PushPromptController = {
    supported: true,
    get push() {
      return push;
    },
    promptState: recordStrongPromptShown(defaultPushPromptState(), NOW),
    storageClosed: false,
    get refreshFailed() {
      return refreshFailed;
    },
    weakShownInSession: true,
    async refresh() {
      return refreshFailed ? null : push;
    },
    async setEnabled() {
      return timeoutOutcome;
    },
    claimWeakPrompt: () => null,
    dismissWeakPrompt() {},
    acknowledgeWeakPrompt() {},
  };
  type WeakSurface = { kind: WeakPromptKind | null; error: string };
  const converge = (
    surface: WeakSurface,
  ): WeakSurface => {
    if (controller.push === null || controller.refreshFailed) {
      return surface;
    }
    return {
      kind: reconcileWeakPromptKind(surface.kind, null, controller.push),
      error: "",
    };
  };
  const staleError = STRINGS.en.pushPrompt.weakEnableFailed;

  let surface: WeakSurface = { kind: "undetermined", error: "" };
  assert.deepEqual(await controller.setEnabled(true), timeoutOutcome);
  surface = { ...surface, error: staleError };
  // An unrelated render leaves the error alone; only an authoritative refresh
  // (a pushState/refreshFailed dependency change) converges the surface.
  assert.deepEqual(surface, { kind: "undetermined", error: staleError });

  // A failed refresh preserves the real current error.
  refreshFailed = true;
  assert.deepEqual(converge(surface), surface);
  refreshFailed = false;

  // Late Allow after the system prompt timed out: hide prompt, clear error.
  push = granted;
  assert.deepEqual(converge(surface), { kind: null, error: "" });

  // Late Don't Allow from an undetermined prompt: hide prompt, clear error.
  surface = { kind: "undetermined", error: staleError };
  push = denied;
  assert.deepEqual(converge(surface), { kind: null, error: "" });

  // Late Don't Allow on a denied retry keeps the denied banner, clears error.
  surface = { kind: "denied", error: staleError };
  push = denied;
  assert.deepEqual(converge(surface), { kind: "denied", error: "" });

  // Late Allow after a denied banner hides it and clears the error.
  surface = { kind: "denied", error: staleError };
  push = granted;
  assert.deepEqual(converge(surface), { kind: null, error: "" });
});

test("D44 prompt surfaces clear stale errors only on authoritative push refresh", () => {
  const settings = source("../src/SettingsScreen.tsx");
  const chat = source("../src/ChatScreen.tsx");
  const keel = source("../src/KeelApp.tsx");

  // ChatScreen: weak prompt state converges with pushState; failed refresh
  // leaves the error and banner untouched. No unrelated render clears it.
  assert.match(chat, /const weakPushState = pushPrompt\?\.push \?\? null;/);
  assert.match(chat, /const weakPushRefreshFailed = pushPrompt\?\.refreshFailed === true;/);
  assert.match(
    chat,
    /useEffect\(\(\) => \{\s*if \(weakPushState === null \|\| weakPushRefreshFailed\) \{\s*return;\s*\}\s*setWeakPushKind\(\(current\) =>\s*reconcileWeakPromptKind\(current, null, weakPushState\),?\s*\);\s*setWeakPushError\(""\);\s*\}, \[weakPushRefreshFailed, weakPushState\]\);/,
  );
  assert.match(
    chat,
    /if \(!weakPromptSessionShown\) \{\s*weakPushRequestedRef\.current = false;\s*setWeakPushKind\(null\);\s*setWeakPushError\(""\);\s*\}/,
  );
  assert.match(
    chat,
    /if \(!surfaceActive\) \{\s*setWeakPushKind\(null\);\s*setWeakPushError\(""\);\s*\}/,
  );

  // SettingsScreen: pushRefresh success clears pushError and stale action
  // errors, but preserves a permission-read failure. The effect only observes
  // authoritative push state changes, not arbitrary renders.
  assert.match(
    settings,
    /const permissionErrorSourceRef = useRef<"none" \| "read" \| "action">\("none"\);/,
  );
  assert.match(
    settings,
    /const clearPermissionError = useCallback\(\(\) => \{\s*permissionErrorSourceRef\.current = "none";\s*setPermissionError\(""\);\s*\}, \[\]\);/,
  );
  assert.match(
    settings,
    /permissionsRef\.current = next;\s*setPermissions\(next\);\s*if \(permissionErrorSourceRef\.current === "read"\) \{\s*clearPermissionError\(\);\s*\}\s*return next;/,
  );
  assert.match(
    settings,
    /permissionErrorSourceRef\.current = "read";\s*setPermissionError\(t\.settings\.permissionReadFailed\);/,
  );
  assert.equal(
    (
      settings.match(
        /permissionErrorSourceRef\.current = "action";\s*setPermissionError\(t\.settings\.actionFailed\);/g,
      ) ?? []
    ).length,
    5,
  );
  assert.match(
    settings,
    /if \(nextPush !== null\) \{\s*setPushError\(""\);\s*if \(permissionErrorSourceRef\.current === "action"\) \{\s*clearPermissionError\(\);\s*\}\s*if \(isVisible\(\)\) \{\s*const claimed = pushClaimWeakRef\.current\?\.\(\) \?\? null;\s*setPushWeakKind\(\(current\) =>\s*reconcileWeakPromptKind\(current, claimed, nextPush\),?\s*\);\s*\}\s*\}/,
  );
  assert.match(
    settings,
    /useEffect\(\(\) => \{\s*if \(\s*page !== "permissions" \|\|\s*pushState === null \|\|\s*pushRefreshFailed\s*\) \{\s*return;\s*\}\s*setPushWeakKind\(\(current\) =>\s*reconcileWeakPromptKind\(current, null, pushState\),?\s*\);\s*setPushError\(""\);\s*if \(permissionErrorSourceRef\.current === "action"\) \{\s*clearPermissionError\(\);\s*\}\s*\}, \[clearPermissionError, page, pushRefreshFailed, pushState\]\);/,
  );

  // KeelApp: a successful push_status refresh clears strongError; late Allow
  // or Deny closes the strong prompt; a late Deny starts the D31 cooldown.
  const refreshStart = keel.indexOf("const refreshPushStatus = useCallback");
  const refreshEnd = keel.indexOf("const setPushEnabled = useCallback", refreshStart);
  assert.ok(refreshStart > 0 && refreshEnd > refreshStart);
  const refreshBlock = keel.slice(refreshStart, refreshEnd);
  const tryStart = refreshBlock.indexOf("try {");
  const catchStart = refreshBlock.indexOf("} catch {", tryStart);
  assert.ok(tryStart > 0 && catchStart > tryStart);
  const refreshOk = refreshBlock.slice(tryStart, catchStart);
  const refreshFail = refreshBlock.slice(catchStart);
  assert.match(refreshOk, /const previous = pushStateRef\.current;/);
  assert.match(refreshOk, /setStrongError\(""\);/);
  assert.match(
    refreshOk,
    /!strongBusyRef\.current &&\s*previous\?\.permission === "undetermined" &&\s*next\.permission === "denied"/,
  );
  assert.match(
    refreshOk,
    /applyPromptState\(\s*recordStrongPromptDenied\(promptStateRef\.current, Date\.now\(\)\),?\s*\);/,
  );
  assert.match(
    refreshOk,
    /if \(!\(next\.enabled && next\.permission === "undetermined"\)\) \{\s*finishStrongPrompt\(\);\s*\}/,
  );
  assert.ok(!refreshFail.includes('setStrongError("")'));
  assert.ok(!refreshFail.includes("finishStrongPrompt()"));

  // Late-answer strong prompt states cannot keep the prompt eligible.
  const shown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  assert.equal(shouldShowStrongPrompt(granted, shown, readyEnv), false);
  assert.equal(shouldShowStrongPrompt(denied, shown, readyEnv), false);
});

test("D44 permission read success preserves action error when push refresh fails", () => {
  const settings = source("../src/SettingsScreen.tsx");
  const refreshStart = settings.indexOf(
    "const refreshPermissions = useCallback",
  );
  const refreshEnd = settings.indexOf("useEffect(() => {", refreshStart);
  assert.ok(refreshStart > 0 && refreshEnd > refreshStart);
  const refreshBlock = settings.slice(refreshStart, refreshEnd);
  const refreshOkStart = refreshBlock.indexOf("permissionsRef.current = next;");
  const refreshOkEnd = refreshBlock.indexOf("} catch {", refreshOkStart);
  assert.ok(refreshOkStart > 0 && refreshOkEnd > refreshOkStart);
  const refreshOk = refreshBlock.slice(refreshOkStart, refreshOkEnd);
  // A successful permission read only clears a prior read-failure error; an
  // action error waits for the subsequent authoritative pushRefresh result.
  assert.match(
    refreshOk,
    /setPermissions\(next\);\s*if \(permissionErrorSourceRef\.current === "read"\) \{\s*clearPermissionError\(\);\s*\}\s*return next;/,
  );
  assert.ok(!/setPermissions\(next\);\s*clearPermissionError\(\);/.test(refreshOk));

  // In the permission-page read path, action errors clear only after
  // pushRefresh succeeds; its catch leaves nextPush null so the action error
  // and dead pushRefreshFailed guard both keep it visible.
  const readStart = settings.indexOf("const read = async () => {");
  const readEnd = settings.indexOf("void read();", readStart);
  assert.ok(readStart > 0 && readEnd > readStart);
  const readBlock = settings.slice(readStart, readEnd);
  assert.match(
    readBlock,
    /try \{\s*nextPush = await pushRefresh\(\);\s*\} catch \{\s*nextPush = null;\s*\}/,
  );
  assert.match(
    readBlock,
    /if \(nextPush !== null\) \{\s*setPushError\(""\);\s*if \(permissionErrorSourceRef\.current === "action"\) \{\s*clearPermissionError\(\);\s*\}/,
  );

  // Model the combined outcome: permission read success leaves action error
  // in place; push refresh failure keeps it, later success clears it.
  let errorSource: string = "action";
  let error: string = STRINGS.en.settings.actionFailed;
  // refreshPermissions succeeds: only a read-source error clears here.
  if (errorSource === "read") {
    errorSource = "none";
    error = "";
  }
  assert.equal(errorSource, "action");
  assert.equal(error, STRINGS.en.settings.actionFailed);
  // pushRefresh fails: nextPush is null, so the action error stays visible.
  let pushRefreshed: PushState | null = null;
  if (pushRefreshed !== null && errorSource === "action") {
    errorSource = "none";
    error = "";
  }
  assert.equal(errorSource, "action");
  assert.equal(error, STRINGS.en.settings.actionFailed);
  // A later successful pushRefresh clears the now-stale action error.
  pushRefreshed = granted;
  if (pushRefreshed !== null && errorSource === "action") {
    errorSource = "none";
    error = "";
  }
  assert.equal(errorSource, "none");
  assert.equal(error, "");
});

test("permission center status copy stays short and plain", () => {
  const en = STRINGS.en.permission.status;
  const zh = STRINGS["zh-Hans"].permission.status;
  assert.equal(en.granted, "Allowed");
  assert.equal(zh.granted, "已允许");
  assert.equal(en.notDetermined, "Not asked");
  assert.equal(zh.notDetermined, "未询问");
  assert.equal(en.denied, "Denied");
  assert.equal(zh.denied, "已拒绝");
  assert.equal(en.restricted, "Restricted");
  assert.equal(zh.restricted, "受限");
  assert.ok(!("checkInSettings" in en));
  assert.ok(!("checkInSettings" in zh));
  assert.ok(!("noAppPermission" in en));
  assert.ok(!("noAppPermission" in zh));
  assert.ok(!("hint" in STRINGS.en.permission));
  assert.ok(!("hint" in STRINGS["zh-Hans"].permission));
});

test("Settings has no app-level reminder switch and keeps the D31 notification row", () => {
  const settings = source("../src/SettingsScreen.tsx");
  const chat = source("../src/ChatScreen.tsx");
  const keel = source("../src/KeelApp.tsx");
  const pushPrompt = source("../src/pushPrompt.ts");
  for (const text of [settings, chat, keel, pushPrompt]) {
    assert.ok(!text.includes("appOff"));
    assert.ok(!text.includes("observePushEnabled"));
  }
  assert.ok(!settings.includes("togglePush"));
  assert.ok(!settings.includes("handlePreferenceToggle"));
  assert.ok(!settings.includes("openPreferenceSettings"));
  assert.ok(!settings.includes("pushBusy"));
  assert.match(settings, /outcome = await pushPrompt\.setEnabled\(true\)/);
  assert.match(chat, /controller\.claimWeakPrompt\(\)/);
});
