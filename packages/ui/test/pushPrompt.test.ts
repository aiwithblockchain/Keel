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
import { pushRootValue } from "../src/settingsSections.ts";
import {
  PUSH_PROMPT_APP_OFF_REMINDER_MS,
  PUSH_PROMPT_COOLDOWN_MS,
  PUSH_PROMPT_MAX_IGNORES,
  PUSH_PROMPT_STORAGE_KEY,
  acknowledgeWeakPrompt,
  beginForegroundSession,
  decidePushEnable,
  defaultPushPromptState,
  dismissStrongPrompt,
  dismissWeakPrompt,
  effectivePushEnabled,
  markWeakPromptShown,
  observePushEnabled,
  readPushPrompt,
  reconcileWeakPromptKind,
  recordStrongPromptDenied,
  recordStrongPromptShown,
  recordWeakPromptShown,
  resetPushPromptRuntimeSession,
  resetPushPromptState,
  resolveDeniedPushState,
  shouldShowStrongPrompt,
  pushSwitchAction,
  shouldShowWeakPrompt,
  supportsPushControls,
  weakPromptAllowsRetry,
  weakPromptEnvironmentOpen,
  weakPromptShownThisSession,
  writePushPrompt,
  type PushPromptState,
  type PushPromptStorage,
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
const appOff: PushState = {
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
  assert.equal(shouldShowStrongPrompt(appOff, initial, readyEnv), false);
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
  assert.equal(weakPromptAllowsRetry("appOff", "android"), false);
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

test("app-level off is respected and only reminded after 14 days", () => {
  let state = defaultPushPromptState();
  state = observePushEnabled(state, false, NOW);
  assert.equal(state.appOffSince, NOW);
  // Turning off again does not restart the 14-day clock.
  assert.equal(observePushEnabled(state, false, NOW + 5_000), state);
  const strongShownState = { ...state, strongShown: true };
  assert.equal(
    shouldShowWeakPrompt(
      appOff,
      strongShownState,
      {
        now: NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS - 1,
        sessionWeakShown: false,
      },
    ),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(appOff, strongShownState, {
      now: NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS,
      sessionWeakShown: false,
    }),
    "appOff",
  );
  // Re-enabling clears the off clock; it never flips enabled by itself.
  assert.equal(observePushEnabled(state, true, NOW + 100).appOffSince, null);
  assert.equal(appOff.enabled, false);
  // Ignore cooldown also applies to the app-off reminder.
  assert.equal(
    shouldShowWeakPrompt(
      appOff,
      {
        ...strongShownState,
        cooldownUntil: NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS + 10,
      },
      {
        now: NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS + 5,
        sessionWeakShown: false,
      },
    ),
    null,
  );
});

test("closing the app-off weak prompt holds a 14-day cooldown at every boundary", () => {
  const base: PushPromptState = {
    ...defaultPushPromptState(),
    strongShown: true,
    appOffSince: NOW,
  };
  const shownAt = NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS;
  assert.equal(
    shouldShowWeakPrompt(appOff, base, {
      now: shownAt,
      sessionWeakShown: false,
    }),
    "appOff",
  );
  const afterShown = recordWeakPromptShown(base, shownAt, "appOff");
  assert.equal(afterShown.ignores, 0);
  assert.equal(
    afterShown.cooldownUntil,
    shownAt + PUSH_PROMPT_APP_OFF_REMINDER_MS,
  );
  assert.equal(
    shouldShowWeakPrompt(appOff, afterShown, {
      now: shownAt,
      sessionWeakShown: false,
    }),
    null,
  );
  const dismissed = dismissWeakPrompt(afterShown, shownAt, "appOff");
  assert.equal(dismissed.ignores, 1);
  assert.equal(
    dismissed.cooldownUntil,
    shownAt + PUSH_PROMPT_APP_OFF_REMINDER_MS,
  );
  // Neither the normal 7-day mark nor one millisecond before 14 days may show.
  for (const offset of [
    PUSH_PROMPT_COOLDOWN_MS,
    PUSH_PROMPT_COOLDOWN_MS + 1,
    PUSH_PROMPT_APP_OFF_REMINDER_MS - 1,
  ]) {
    assert.equal(
      shouldShowWeakPrompt(appOff, dismissed, {
        now: shownAt + offset,
        sessionWeakShown: false,
      }),
      null,
      `appOff stays quiet at +${offset}ms`,
    );
  }
  assert.equal(
    shouldShowWeakPrompt(appOff, dismissed, {
      now: shownAt + PUSH_PROMPT_APP_OFF_REMINDER_MS,
      sessionWeakShown: false,
    }),
    "appOff",
  );
});

test("Open Settings acknowledges a weak prompt for 7 days without adding ignores", () => {
  const shown = recordStrongPromptShown(defaultPushPromptState(), NOW);
  const afterShown = recordWeakPromptShown(shown, NOW);
  const acknowledged = acknowledgeWeakPrompt(afterShown, NOW, "denied");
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
  // Acknowledging the app-off reminder uses the 14-day interval.
  const offAcknowledged = acknowledgeWeakPrompt(
    { ...afterShown, appOffSince: NOW },
    NOW,
    "appOff",
  );
  assert.equal(offAcknowledged.ignores, afterShown.ignores);
  assert.equal(
    offAcknowledged.cooldownUntil,
    NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS,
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
  const shownState = recordWeakPromptShown(strongShown, NOW, "undetermined");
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
  // The app-off reminder holds its 14-day interval from the show itself.
  const base: PushPromptState = {
    ...defaultPushPromptState(),
    strongShown: true,
    appOffSince: NOW,
  };
  const shownAt = NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS;
  const offShown = recordWeakPromptShown(base, shownAt, "appOff");
  assert.equal(offShown.ignores, 0);
  assert.equal(
    offShown.cooldownUntil,
    shownAt + PUSH_PROMPT_APP_OFF_REMINDER_MS,
  );
  assert.equal(
    shouldShowWeakPrompt(appOff, offShown, {
      now: shownAt + PUSH_PROMPT_COOLDOWN_MS,
      sessionWeakShown: false,
    }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(appOff, offShown, {
      now: shownAt + PUSH_PROMPT_APP_OFF_REMINDER_MS,
      sessionWeakShown: false,
    }),
    "appOff",
  );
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
    appOffSince: null,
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
      appOffSince: "yesterday",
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
  // Every pushPrompt / notificationsPage key exists and is non-empty in both
  // locales with the same key set.
  for (const prefix of [en.pushPrompt, en.settings.notificationsPage]) {
    void prefix;
  }
  assert.deepEqual(
    Object.keys(en.pushPrompt).sort(),
    Object.keys(zh.pushPrompt).sort(),
  );
  assert.deepEqual(
    Object.keys(en.settings.notificationsPage).sort(),
    Object.keys(zh.settings.notificationsPage).sort(),
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    for (const value of Object.values(STRINGS[locale].pushPrompt)) {
      assert.ok(value.length > 0);
    }
    for (const value of Object.values(STRINGS[locale].settings.notificationsPage)) {
      assert.ok(value.length > 0);
    }
  }
  assert.equal(
    en.settings.notificationsPage.loadFailed,
    "Couldn’t load notification settings. Try again.",
  );
  assert.equal(
    zh.settings.notificationsPage.loadFailed,
    "无法加载通知设置，请重试。",
  );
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
    /recordWeakPromptShown\(promptStateRef\.current, Date\.now\(\), kind\)/,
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
    /strongOpen &&\s*\(vaultUi\.vault !== "unlocked" \|\|\s*vaultUi\.lock !== null \|\|\s*networkPermissionView\.dialogOpen \|\|\s*termsRecord === null \|\|\s*termsGateVisible\(termsRecord\)\)/,
  );
  // Settings reads push_status on entry/resume, shows switch + permission
  // actions, and keeps the legacy page under the capability branch.
  assert.match(settings, /pushPrompt\?\.refresh/);
  assert.match(settings, /const next = await pushRefresh\(\);/);
  assert.match(settings, /platform\.subscribeAppState\(\(state\) => \{\s*if \(state === "active"\) \{\s*void read\(\);/);
  assert.match(
    settings,
    /const pushSwitchOn =\s*pushState !== null && effectivePushEnabled\(pushState\);/,
  );
  assert.match(settings, /role="switch"[\s\S]*aria-checked=\{pushSwitchOn\}/);
  assert.match(
    settings,
    /className=\{`switch\$\{pushSwitchOn \? " on" : ""\}`\}/,
  );
  assert.match(settings, /onClick=\{\(\) => void handlePushSwitch\(\)\}/);
  assert.match(settings, /togglePush\(true\)/);
  assert.doesNotMatch(settings, /togglePush\(!pushState\.enabled\)/);
  assert.match(settings, /openAppSettings\("notifications"\)/);
  assert.match(settings, /useRef\(pushPrompt\?\.claimWeakPrompt\)/);
  assert.match(settings, /pushClaimWeakRef\.current\?\.\(\)/);
  assert.match(settings, /pushPrompt\?\.dismissWeakPrompt\(kind\)/);
  assert.match(settings, /onClick=\{\(\) => dismissWeakPush\(pushWeakKind\)\}/);
  assert.match(
    settings,
    /async function openWeakPushSettings\(kind: WeakPromptKind\): Promise<void> \{\s*if \(!\(await openPushSettings\(\)\)\) \{\s*return;\s*\}\s*pushPrompt\?\.acknowledgeWeakPrompt\(kind\);\s*setPushWeakKind\(null\);/,
  );
  assert.match(
    settings,
    /onClick=\{\(\) => void openWeakPushSettings\(pushWeakKind\)\}/,
  );
  // The persistent Notifications row keeps its plain Open Settings behavior
  // (no weak-prompt acknowledgement/cooldown).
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
  assert.match(settings, /onClick=\{\(\) => void openPushSettings\(\)\}/);
  assert.match(settings, /pushSupported \? \(/);
  // App permissions' notification row is read-only when push controls exist;
  // the legacy request path stays behind the capability-free default.
  const settingsRowStart = settings.indexOf(
    "function permissionRow(state: PermissionState) {",
  );
  const settingsRowEnd = settings.indexOf("// Restart demo:", settingsRowStart);
  assert.ok(settingsRowStart > 0 && settingsRowEnd > settingsRowStart);
  const settingsRow = settings.slice(settingsRowStart, settingsRowEnd);
  assert.match(
    settingsRow,
    /permissionRowAction\(state, \{\s*pushControlsSupported: pushSupported,\s*\}\)/,
  );
  assert.match(settingsRow, /if \(action === "request"\)/);
  assert.match(settingsRow, /requestPermission\(state\.kind\)/);
  const requestStart = settings.indexOf(
    "async function requestPermission(kind: PermissionKind)",
  );
  assert.ok(requestStart > 0);
  assert.match(
    settings.slice(requestStart, requestStart + 400),
    /if \(pushSupported && kind === "notifications"\) \{\s*return;\s*\}/,
  );
  // ChatScreen claims the weak prompt after accepted send and new inbound.
  assert.match(chat, /controller\.claimWeakPrompt\(\)/);
  assert.match(chat, /subscribeOutboxAccepted\(address, \(\) => \{[\s\S]*?requestWeakPush\(\);/);
  assert.match(chat, /message-received[\s\S]*?requestWeakPush\(\);/);
  assert.match(chat, /className="notice push-prompt-inline"/);
  assert.match(
    chat,
    /function dismissWeakPush\(kind: WeakPromptKind\): void \{\s*pushPromptRef\.current\?\.dismissWeakPrompt\(kind\);/,
  );
  assert.match(chat, /onClick=\{\(\) => dismissWeakPush\(weakPushKind\)\}/);
  assert.match(
    chat,
    /async function openWeakPushSettings\(kind: WeakPromptKind\): Promise<void> \{\s*if \(!\(await openPushSettingsForChat\(\)\)\) \{\s*return;\s*\}\s*pushPromptRef\.current\?\.acknowledgeWeakPrompt\(kind\);\s*setWeakPushKind\(null\);/,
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
    /onClick=\{\(\) => void openWeakPushSettings\(weakPushKind\)\}/,
  );
  assert.match(
    keel,
    /dismissWeakPromptState\(promptStateRef\.current, Date\.now\(\), kind\)/,
  );
  assert.match(
    keel,
    /acknowledgeWeakPromptState\(promptStateRef\.current, Date\.now\(\), kind\)/,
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
    /const next = nextPendingPushWake\(\{\s*pending: pendingWakeRef\.current,\s*phase,\s*mounted: mounted\.current,\s*signedIn: signedIn\.current,\s*ended: ended\.current,\s*\}\);/,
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

  // Explicitly Disabled + denied remains on the app-off reminder branch after
  // cooldown, never the enabled=true denied weak prompt.
  let promptState = recordStrongPromptShown(defaultPushPromptState(), NOW);
  promptState = observePushEnabled(promptState, false, NOW);
  promptState = recordStrongPromptDenied(promptState, NOW);
  assert.equal(promptState.appOffSince, NOW);
  assert.equal(
    shouldShowWeakPrompt(authoritative, promptState, {
      now: NOW + 7 * 24 * 60 * 60 * 1000,
      sessionWeakShown: false,
    }),
    null,
  );
  assert.equal(
    shouldShowWeakPrompt(authoritative, promptState, {
      now: NOW + PUSH_PROMPT_APP_OFF_REMINDER_MS,
      sessionWeakShown: false,
    }),
    "appOff",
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
  assert.match(deniedBlock, /observePushEnabled\(/);
  assert.doesNotMatch(deniedBlock, /enabled\s*\|\|\s*current\.enabled/);
  assert.doesNotMatch(deniedBlock, /tokenAvailable\s*:/);
  assert.ok(!keel.includes("push-wake"));
});


test("Settings notifications shows a retryable error when push refresh fails", () => {
  const settings = source("../src/SettingsScreen.tsx");
  assert.match(
    settings,
    /const pushRefreshFailed = pushPrompt\?\.refreshFailed === true;/,
  );
  assert.match(
    settings,
    /\{pushRefreshFailed \? \(\s*<>\s*<p className="hint lock-error" role="alert">\s*\{t\.settings\.notificationsPage\.loadFailed\}\s*<\/p>[\s\S]*?onClick=\{\(\) => void pushPrompt\?\.refresh\(\)\}[\s\S]*?\{t\.retry\}/,
  );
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
  const appOffPush: PushState = {
    enabled: false,
    permission: "denied",
    tokenAvailable: true,
  };
  // Permission became granted after returning from system settings: the old
  // denied/undetermined banner must disappear.
  assert.equal(reconcileWeakPromptKind("denied", null, granted), null);
  assert.equal(reconcileWeakPromptKind("undetermined", null, granted), null);
  // App-level off no longer matches a denied banner; switching back on no
  // longer matches an app-off banner.
  assert.equal(reconcileWeakPromptKind("denied", null, appOffPush), null);
  assert.equal(reconcileWeakPromptKind("appOff", null, deniedPush), null);
  // Still-applicable banners remain when no new claim was consumed.
  assert.equal(reconcileWeakPromptKind("denied", null, deniedPush), "denied");
  assert.equal(reconcileWeakPromptKind("appOff", null, appOffPush), "appOff");
  // A fresh claim wins.
  assert.equal(
    reconcileWeakPromptKind("denied", "undetermined", undetermined),
    "undetermined",
  );
  const settings = source("../src/SettingsScreen.tsx");
  assert.match(
    settings,
    /const claimed = pushClaimWeakRef\.current\?\.\(\) \?\? null;\s*setPushWeakKind\(\(current\) =>\s*reconcileWeakPromptKind\(current, claimed, next\),?\s*\);/,
  );
});

test("effective push switch and switch action cover the full PushState matrix", () => {
  const cases: readonly [
    PushState,
    boolean,
    "enable" | "disable" | "open-settings",
  ][] = [
    [
      { enabled: true, permission: "granted", tokenAvailable: true },
      true,
      "disable",
    ],
    [
      { enabled: false, permission: "granted", tokenAvailable: true },
      false,
      "enable",
    ],
    [
      { enabled: true, permission: "denied", tokenAvailable: true },
      false,
      "open-settings",
    ],
    [
      { enabled: false, permission: "denied", tokenAvailable: false },
      false,
      "open-settings",
    ],
    [
      { enabled: true, permission: "undetermined", tokenAvailable: false },
      false,
      "enable",
    ],
    [
      { enabled: false, permission: "undetermined", tokenAvailable: false },
      false,
      "enable",
    ],
  ];
  for (const [push, enabled, action] of cases) {
    assert.equal(
      effectivePushEnabled(push),
      enabled,
      `${push.permission}/${push.enabled}`,
    );
    assert.equal(
      pushSwitchAction(push),
      action,
      `${push.permission}/${push.enabled}`,
    );
  }
  assert.equal(effectivePushEnabled(null), false);

  const settings = source("../src/SettingsScreen.tsx");
  assert.match(
    settings,
    /const pushSwitchOn =\s*pushState !== null && effectivePushEnabled\(pushState\);/,
  );
  assert.match(settings, /aria-checked=\{pushSwitchOn\}/);
  assert.match(
    settings,
    /className=\{`switch\$\{pushSwitchOn \? " on" : ""\}`\}/,
  );
  assert.match(settings, /onClick=\{\(\) => void handlePushSwitch\(\)\}/);
  const switchStart = settings.indexOf("function handlePushSwitch()");
  assert.ok(switchStart > 0);
  const switchEnd = settings.indexOf("\n  }", switchStart);
  assert.ok(switchEnd > switchStart);
  const switchBlock = settings.slice(switchStart, switchEnd);
  assert.match(switchBlock, /switch \(pushSwitchAction\(pushState\)\)/);
  const openStart = switchBlock.indexOf('case "open-settings":');
  const openEnd = switchBlock.indexOf('case "enable":', openStart);
  assert.ok(openStart >= 0 && openEnd > openStart);
  const openCase = switchBlock.slice(openStart, openEnd);
  assert.match(openCase, /void openPushSettings\(\);/);
  assert.doesNotMatch(openCase, /togglePush|setEnabled|pushPrompt/);
  assert.match(switchBlock, /case "enable":\s*void togglePush\(true\);/);
  assert.match(switchBlock, /case "disable":\s*void togglePush\(false\);/);
  assert.match(settings, /onClick=\{\(\) => void togglePush\(true\)\}/);
  assert.match(
    settings,
    /pushState\.permission === "denied"\s*\?\s*t\.settings\.notificationsPage\.deniedHint\s*:\s*pushState\.permission === "undetermined"\s*\?\s*t\.settings\.notificationsPage\.undeterminedHint\s*:\s*pushState\.enabled\s*\?\s*t\.settings\.notificationsPage\.grantedHint\s*:\s*t\.settings\.notificationsPage\.offHint/,
  );
});

test("push root value prioritizes system denial over app intent", () => {
  const t = STRINGS.en;
  const cases: readonly [PushState | null, string | undefined][] = [
    [null, undefined],
    [
      { enabled: true, permission: "denied", tokenAvailable: true },
      t.settings.notificationsPage.systemOff,
    ],
    [
      { enabled: false, permission: "denied", tokenAvailable: false },
      t.settings.notificationsPage.systemOff,
    ],
    [
      { enabled: true, permission: "granted", tokenAvailable: true },
      t.settings.notificationsPage.on,
    ],
    [
      { enabled: false, permission: "granted", tokenAvailable: true },
      t.settings.notificationsPage.off,
    ],
    [
      { enabled: true, permission: "undetermined", tokenAvailable: false },
      t.settings.notificationsPage.notAsked,
    ],
    [
      { enabled: false, permission: "undetermined", tokenAvailable: false },
      t.settings.notificationsPage.off,
    ],
  ];
  for (const [push, expected] of cases) {
    assert.equal(pushRootValue(push, t), expected);
  }
});

test("notification hint copy reflects the effective state", () => {
  const en = STRINGS.en.settings.notificationsPage;
  const zh = STRINGS["zh-Hans"].settings.notificationsPage;
  assert.equal(
    en.grantedHint,
    "Notifications are on. You can turn them off in Keel anytime.",
  );
  assert.equal(zh.grantedHint, "通知已开启；你可以随时在应用内关闭。");
  assert.equal(
    en.offHint,
    "Notifications are off. You can turn them back on anytime.",
  );
  assert.equal(zh.offHint, "通知已关闭，你可以随时重新开启。");
  assert.equal(
    en.deniedHint,
    "System notifications are off, so Keel can’t alert you. Go to system settings to allow notifications.",
  );
  assert.equal(
    zh.deniedHint,
    "系统通知已关闭，Keel 无法提醒你。前往系统设置允许通知。",
  );
  assert.equal(
    en.undeterminedHint,
    "Notifications are off until you allow system permission. Turn on notifications to get alerts for new messages.",
  );
  assert.equal(
    zh.undeterminedHint,
    "尚未允许系统通知权限，开启后将请求权限，允许后即可收到新消息提醒。",
  );
});

test("decidePushEnable stays a pure helper while the Settings switch routes denied to system settings", () => {
  const state: PushPromptState = {
    ...defaultPushPromptState(),
    strongShown: true,
    cooldownUntil: NOW + PUSH_PROMPT_COOLDOWN_MS,
  };
  // Android during cooldown: never call the platform; guide Open Settings.
  assert.equal(
    decidePushEnable(true, denied, state, "android", NOW),
    "openSettings",
  );
  assert.equal(
    decidePushEnable(
      true,
      denied,
      state,
      "android",
      NOW + PUSH_PROMPT_COOLDOWN_MS - 1,
    ),
    "openSettings",
  );
  // Android after cooldown: explicit retry is allowed.
  assert.equal(
    decidePushEnable(
      true,
      denied,
      state,
      "android",
      NOW + PUSH_PROMPT_COOLDOWN_MS,
    ),
    "allow",
  );
  // iOS never retries a system permission request after denial.
  assert.equal(
    decidePushEnable(
      true,
      denied,
      state,
      "ios",
      NOW + PUSH_PROMPT_COOLDOWN_MS + 1,
    ),
    "openSettings",
  );
  // Turning off or an undetermined permission keeps the normal flow.
  assert.equal(
    decidePushEnable(false, denied, state, "android", NOW),
    "allow",
  );
  assert.equal(
    decidePushEnable(true, undetermined, state, "android", NOW),
    "allow",
  );
  // decidePushEnable stays a pure helper; the Settings switch uses
  // pushSwitchAction and never calls pushSetEnabled while permission=denied.
  const settings = source("../src/SettingsScreen.tsx");
  assert.doesNotMatch(settings, /decidePushEnable\(/);
  assert.doesNotMatch(settings, /togglePush\(!pushState\.enabled\)/);
  const switchStart = settings.indexOf("function handlePushSwitch()");
  assert.ok(switchStart > 0);
  const switchEnd = settings.indexOf("\n  }", switchStart);
  const switchBlock = settings.slice(switchStart, switchEnd);
  const openStart = switchBlock.indexOf('case "open-settings":');
  const openEnd = switchBlock.indexOf('case "enable":', openStart);
  assert.ok(openStart >= 0 && openEnd > openStart);
  const openCase = switchBlock.slice(openStart, openEnd);
  assert.match(openCase, /void openPushSettings\(\);/);
  assert.doesNotMatch(openCase, /setEnabled|togglePush|pushPrompt/);
  const toggleStart = settings.indexOf("async function togglePush(enabled: boolean)");
  assert.ok(toggleStart > 0);
  const toggleEnd = settings.indexOf("function handlePushSwitch", toggleStart);
  const toggleBlock = settings.slice(toggleStart, toggleEnd);
  assert.match(toggleBlock, /pushPrompt\.setEnabled\(enabled\)/);
  assert.match(toggleBlock, /if \(!pushPrompt \|\| pushBusy\)/);
});
