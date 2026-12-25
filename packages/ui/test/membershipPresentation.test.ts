import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MEMBERSHIP_STRINGS,
  formatMembershipDateWithZone,
  membershipChannelNote,
  membershipErrorStrings,
  membershipNoticeText,
  membershipPlatformNote,
  membershipPurchaseChannel,
  membershipStrings,
} from "../src/membershipI18n.ts";
import {
  createMembershipStore,
  MEMBERSHIP_CONFIRM_POLL_DELAYS_MS,
  PENDING_DRAIN_RETRY_DELAYS_MS,
  membershipTopState,
} from "../src/membershipState.ts";

const read = (path: string) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const page = read("MembershipPage.tsx");
const paywall = read("MembershipPaywall.tsx");
const settings = read("SettingsScreen.tsx");
const provider = read("CoreProvider.tsx");
const i18n = read("membershipI18n.ts");
const css = read("membership.css");
const chat = read("ChatScreen.tsx");

test("paywall renders read-only explanation, status and close/navigation actions", () => {
  assert.match(paywall, /useMembership\(\)/);
  assert.match(paywall, /useMembershipController\(\)/);
  assert.match(paywall, /const top = membershipTopState\(store, now\);/);
  assert.match(paywall, /void controller\.refreshNow\(\);/);
  assert.match(paywall, /store\.expireIfDue\(next\)/);
  assert.match(paywall, /const processing = top === "PROCESSING";/);
  assert.match(paywall, /const active = top === "PLUS";/);
  assert.match(paywall, /const free = top === "FREE";/);
  assert.doesNotMatch(
    paywall,
    /controller\s*\.(purchase|restore|loadProducts)\(/,
    "the paywall never starts a transaction or loads products",
  );
  assert.doesNotMatch(
    paywall,
    /productsView|paywallActions|startedRef|sawProcessingRef|paywallRestore|buyWithPrice|addWithPrice|paywallPrice|membership-price/,
  );
  assert.doesNotMatch(paywall, /purchaseMembershipPlan\(|restoreMembershipPurchases\(/);
  assert.doesNotMatch(
    paywall,
    /store\.purchaseBlocked|onUpgrade|onRestore|onOpenDoc|offline|errorText|membershipNoticeText|membershipErrorStrings/,
  );
  // FREE CTA and redirect note require an available plan page and adapter.
  assert.match(
    paywall,
    /\{free && canViewPlans && onOpenMembership \? \(\s*<p className="membership-note">\{t\.paywallRedirectNote\}/,
  );
  assert.match(
    paywall,
    /\{free \? \(\s*canViewPlans && onOpenMembership \? \([\s\S]*?t\.paywallViewPlans[\s\S]*?t\.paywallNotNow[\s\S]*?\) : \([\s\S]*?\{t\.close\}/,
  );
  assert.match(
    paywall,
    /\) : checking \? \(\s*<button[\s\S]*?onClick=\{onClose\}[\s\S]*?\{t\.paywallNotNow\}/,
  );
  assert.match(
    paywall,
    /\{\(processing \|\| active\) && onOpenMembership \? \([\s\S]*?t\.paywallViewStatus/,
    "PROCESSING/PLUS status CTA only needs onOpenMembership, never canViewPlans",
  );
  assert.match(paywall, /onClick=\{handleOpenMembership\}/);
  assert.match(
    paywall,
    /skipRestoreRef\.current = true;\s*onClose\(\);\s*onOpenMembership\?\.\(\);/,
    "CTA closes first and skips restoring the hidden chat opener",
  );
  assert.match(
    paywall,
    /\{platform === "ios" && !canViewPlans \? \(\s*<p className="membership-note">\{t\.purchaseUnavailable\}/,
  );
  assert.match(paywall, /checkingFailed = false/);
  assert.match(paywall, /if \(onRetry\) \{/);
  assert.match(paywall, /controller\.retryStatus\(\)/);
  // Processing copy covers switch/restore/approval variants.
  assert.match(paywall, /switchingConfirmQuarterly/);
  assert.match(paywall, /restoreStagedNotice/);
  assert.match(paywall, /awaitingTitle/);
  assert.match(paywall, /t\.checkingFailed/);
  assert.match(paywall, /t\.checkingRetry/);
  // Processing branch renders no purchase or navigation buttons inside the
  // read-only notice path.
  const processingBranch = paywall.slice(
    paywall.indexOf("processing && operation ?"),
    paywall.indexOf('<div className="dialog-actions">'),
  );
  assert.match(processingBranch, /processingTitle/);
  assert.doesNotMatch(
    processingBranch,
    /handleOpenMembership|paywallViewPlans|paywallViewStatus|subscribeWithPrice/,
  );
});

test("paywall has no purchase or restore action export", () => {
  assert.doesNotMatch(paywall, /export function paywallActions/);
  assert.doesNotMatch(paywall, /purchase\("annual"\)/);
  assert.doesNotMatch(paywall, /controller\s*\.restore\(\)/);
});

test("paywall auto-closes only when a non-PLUS open becomes PLUS", () => {
  assert.match(paywall, /const wasNotPlusRef = useRef\(top !== "PLUS"\);/);
  assert.match(
    paywall,
    /if \(\s*wasNotPlusRef\.current &&\s*top === "PLUS" &&\s*snapshot &&\s*snapshot\.status\.until > now\s*\) \{\s*wasNotPlusRef\.current = false;\s*onClose\(\);\s*\}/,
    "opening while already PLUS stays read-only; non-PLUS → PLUS closes once",
  );
});

test("membership page enforces two-layer state and B6 read-only gating", () => {
  assert.match(page, /const top = membershipTopState\(store, now\);/);
  assert.match(page, /membershipStoreKitManaged\(status, now, controller\.products\)/);
  // FREE layer only: plans, subscribe, restore text-entry.
  assert.match(page, /\{top === "FREE" \?/);
  assert.match(page, /className="membership-restore-link"/);
  assert.match(page, /t\.restoreHint/);
  assert.match(page, /disabled=\{!purchaseReady\}/);
  assert.match(page, /!store\.purchaseBlocked/);
  assert.match(page, /selectedProductMissing/);
  assert.match(page, /role="radiogroup"/);
  assert.match(page, /tabIndex=\{selected \? 0 : -1\}/);
  assert.match(page, /data-plan=\{id\}/);
  // PROCESSING lightweight page has no plans/actions.
  assert.match(page, /\{top === "PROCESSING" && processing \?/);
  const processingCard = page.slice(
    page.indexOf('top === "PROCESSING" && processing'),
    page.indexOf('{top === "FREE" ?'),
  );
  assert.match(processingCard, /membership-sync-card/);
  assert.doesNotMatch(processingCard, /plan-card|restore-link|subscribe/);
  // PLUS: current card always; no subscribe button; at most one change entry.
  assert.match(page, /\{top === "PLUS" && status \?/);
  const plusBranch = page.slice(page.indexOf('{top === "PLUS" && status ?'));
  assert.doesNotMatch(plusBranch, /\bt\.subscribe\b|subscribeWithPrice/);
  assert.match(page, /\{showAutoRenewStatus && status\.autoRenew === true \?/);
  assert.match(page, /showAutoRenewStatus && status\.autoRenew === false \?/);
  assert.match(page, /t\.renewUnknownNote/);
  assert.match(page, /remaining && showAutoRenewStatus/);
  assert.match(page, /\{managed && !crossChannelReadOnly \? \([\s\S]*?membership-manage-button/);
  assert.match(page, /disabled=\{!canPurchase\}[\s\S]*?openManage/);
  // Pending server change: pending card with hint line, no disabled button/CTA.
  assert.match(page, /const pendingTarget =/);
  assert.match(page, /serverPendingPlan\s*&&\s*serverPendingPlan !== currentPlan/);
  assert.doesNotMatch(page, /localPending/);
  assert.match(page, /pendingPlanChangeText\(/);
  const pendingBranch = page.slice(
    page.indexOf(") : pendingTarget ? ("),
    page.indexOf(") : currentPlan &&"),
  );
  assert.match(pendingBranch, /className="change-card"/);
  assert.match(pendingBranch, /className="change-card-head"/);
  assert.match(pendingBranch, /className="change-tag pending"/);
  assert.match(pendingBranch, /className="change-text"/);
  assert.match(
    pendingBranch,
    /<p className="change-hint">\{t\.pendingPlanChangeHint\}<\/p>/,
  );
  assert.doesNotMatch(
    pendingBranch,
    /<button|disabled|role=|aria-|tabIndex|onClick|pendingPlanChangeButton/,
  );
  // Change card requires known current + other plan + price + no pending/op.
  assert.match(page, /currentPlan &&\s*\n\s*otherPlan &&\s*\n\s*planPrice\(otherPlan\) &&\s*\n\s*!serverHasPending &&\s*\n\s*!operation/);
  assert.match(page, /store\.purchaseBlocked/);
  assert.match(page, /t\.switchToAnnualWithPrice/);
  assert.match(page, /t\.switchToQuarterlyWithPrice/);
  assert.match(page, /t\.switchRules/);
  assert.match(page, /currentPlan === null[\s\S]*?currentPlanUnknownNote/);
  // B6: non-managed entitlement is read-only (no operation/pending/change).
  assert.match(page, /\{!managed \|\| crossChannelReadOnly \? null : operation \?/);
  // Date formatting and expiry timers.
  assert.match(page, /formatMembershipDateWithZone\(until, t\)/);
  assert.match(page, /formatMembershipRemaining\(until - now, t\)/);
  assert.match(page, /store\.expireIfDue\(next\)/);
  assert.match(page, /t\.memberUntil\(fullUntil\)/);
  // Manage dialog: autoRenew=false variant, store action, disabled by host.
  assert.match(page, /status\?\.autoRenew === false[\s\S]*?manageNoteAutoRenewOff/);
  assert.match(page, /controller\.openManagement\(\)/);
  assert.match(page, /disabled=\{!canPurchase\}[\s\S]*?controller\.openManagement/);
  assert.match(page, /controller\.dismissAwaitingApproval\(\)/);
  // No hardcoded prices/URLs in the page.
  assert.doesNotMatch(page, /\$\d|¥\d|https?:\/\//);
});

test("settings root and account block stay in sync with top state and date helper", () => {
  assert.match(settings, /const membershipTop = membershipTopState\(membershipStore, Date\.now\(\)\);/);
  assert.match(settings, /const membershipProcessing = membershipTop === "PROCESSING";/);
  assert.match(settings, /membershipDisplayChecking/);
  assert.match(settings, /membershipTop === "CHECKING" \|\| membershipTop === "CHECK_FAILED"/);
  assert.match(settings, /membershipAccountPhase/);
  assert.match(settings, /membershipCanUpgrade=\{\s*membershipCanPurchase && membershipTop === "FREE"\s*\}/);
  assert.match(settings, /formatMembershipDate\(membershipSnapshot\.status\.until\)/);
  assert.match(settings, /membershipT\.checkingValue/);
  assert.match(settings, /membershipT\.processingValue/);
  assert.match(settings, /membershipT\.memberUntil\(/);
  assert.match(settings, /badgeProcessing/);
  // PLUS switch/approval remains PLUS (membershipProcessing is false).
  assert.match(settings, /membershipTop === "PROCESSING"/);
  // Account block receives derived phase and processing string override.
  assert.match(settings, /membershipT=\{accountMembershipT\}/);
  assert.match(settings, /membershipPhase=\{membershipAccountPhase\}/);
  assert.match(settings, /badgeFree: membershipT\.badgeProcessing/);
  // Shared page receives store/controller products and canPurchase.
  assert.match(settings, /<MembershipPage[\s\S]*?products=\{membershipProducts\}/);
  assert.match(settings, /void membershipController\.loadProducts\(\);/);
});

test("provider shares one store/controller and pauses polling on locks", () => {
  assert.match(provider, /createMembershipStore\(\)/);
  assert.match(provider, /new MembershipController\(/);
  assert.match(provider, /controller\.syncSession\(view\)/);
  assert.match(provider, /controller\.setLocked\(true\)/);
  assert.match(provider, /subscribeUiEvent\?\.\("app-locked"/);
  assert.match(provider, /subscribeUiEvent\?\.\("soft-locked"/);
  assert.match(provider, /controller\.handlePendingEvent\(\)/);
  assert.match(provider, /controller\.handleDrainOutcome\(outcome\)/);
  assert.match(provider, /startMembershipRefreshLoop\(/);
});

test("membership css adds semantic-token styling for new states", () => {
  for (const cls of [
    ".membership-badge.processing",
    ".membership-renew.neutral",
    ".membership-card.plus .membership-title",
    ".membership-upgrade-heading",
    ".membership-banner",
    ".membership-sync-card",
    ".membership-sync-ring",
    ".membership-sync-title",
    ".membership-sync-sub",
    ".membership-sync-hint",
    ".membership-steps",
    ".membership-dismiss",
    ".membership-restore-link",
    ".membership-restore-hint",
    ".membership-current-card",
    ".membership-current-head",
    ".membership-current-label",
    ".membership-current-plan",
    ".membership-current-until",
    ".membership-pill",
    ".membership-pill.on",
    ".membership-pill.off",
    ".membership-remaining",
    ".membership-manage-button",
    ".change-card",
    ".change-card-head",
    ".change-tag",
    ".change-tag.pending",
    ".change-text",
    ".change-rules",
  ]) {
    assert.ok(css.includes(cls), `missing CSS rule ${cls}`);
  }
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?membership-sync-ring/);
  assert.doesNotMatch(css, /(?:#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\()/);
  assert.doesNotMatch(css, /var\(--navy/);
});

test("membership hero branches by top state and reserves brass for PLUS", () => {
  const heroStart = page.indexOf("const heroStatus =");
  const heroEnd = page.indexOf("const platformNote =", heroStart);
  assert.ok(heroStart > 0 && heroEnd > heroStart, "hero copy derivation exists");
  const hero = page.slice(heroStart, heroEnd);
  assert.match(
    hero,
    /const heroStatus = top === "FREE" \? t\.freeStatus : headerValue;/,
  );
  assert.match(
    hero,
    /const heroStatusClass =\s*top === "PLUS" \? "membership-renew" : "membership-renew neutral";/,
  );
  assert.match(
    hero,
    /const heroTitle =\s*top === "PLUS"\s*\?\s*t\.plusTitle\s*:\s*top === "FREE"\s*\?\s*t\.freeTitle\s*:\s*t\.statusTitle;/,
  );
  assert.match(
    hero,
    /const heroLede =\s*top === "PLUS" \? t\.lede : top === "FREE" \? t\.freeLede : null;/,
  );
  // Cross-channel/source never changes the hero: active PLUS stays PLUS,
  // inactive remains FREE; only active PLUS takes the brass card/title.
  assert.doesNotMatch(hero, /crossChannelReadOnly|channel|source/);
  assert.match(
    page,
    /className=\{`membership-card\$\{top === "PLUS" \? " plus" : ""\}`\}/,
  );
  assert.match(
    page,
    /\{heroStatus \? \(\s*<span className=\{heroStatusClass\}>\{heroStatus\}<\/span>\s*\) : null\}/,
  );
  assert.match(page, /<h2 className="membership-title">\{heroTitle\}<\/h2>/);
  assert.match(
    page,
    /\{heroLede \? \(\s*<p className="membership-lede">\{heroLede\}<\/p>\s*\) : null\}/,
  );
  // No unconditional Plus title/lede remains in the hero.
  assert.doesNotMatch(page, /<h2 className="membership-title">\{t\.plusTitle\}/);
  assert.doesNotMatch(page, /<p className="membership-lede">\{t\.lede\}/);
});

test("upgrade heading renders only in the iOS FREE purchase branch before plans", () => {
  assert.match(
    page,
    /const showUpgradeHeading = top === "FREE" && iosStore;/,
  );
  const headingAt = page.indexOf(
    '<h3 className="membership-upgrade-heading">{t.upgradeHeading}</h3>',
  );
  const addressAt = page.indexOf("{t.addressBindingNote}");
  const freeAt = page.indexOf('{top === "FREE" ?');
  const plansAt = page.indexOf('className="plan-wrap"');
  assert.ok(headingAt > 0, "upgrade heading is rendered");
  assert.ok(
    headingAt < addressAt && addressAt < freeAt && freeAt < plansAt,
    "heading sits above the address note and the iOS plan list",
  );
  assert.match(
    page,
    /\{showUpgradeHeading \? \(\s*<h3 className="membership-upgrade-heading">\{t\.upgradeHeading\}<\/h3>\s*\) : null\}/,
  );
  // Android/desktop/web FREE branches never render plans or the heading.
  assert.match(page, /const iosStore = platform === "ios";/);
  assert.doesNotMatch(page, /aria-live[^>]*membership-upgrade-heading/);
});

test("FREE plan A copy and neutral styles stay aligned with the design draft", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.freeStatus, "Not subscribed to Plus");
  assert.equal(zh.freeStatus, "尚未订阅 Plus");
  assert.equal(en.freeTitle, "Free plan");
  assert.equal(zh.freeTitle, "免费版");
  assert.equal(
    en.freeLede,
    "Receiving messages is always free. Subscribe to Plus to send photos and voice messages.",
  );
  assert.equal(
    zh.freeLede,
    "接收消息永远免费。订阅 Plus 后可发送图片和语音消息。",
  );
  assert.equal(en.statusTitle, "Membership status");
  assert.equal(zh.statusTitle, "会员状态");
  assert.equal(en.upgradeHeading, "Upgrade to Plus");
  assert.equal(zh.upgradeHeading, "升级到 Plus");
  assert.doesNotMatch(en.freeLede, /Membership follows this address/);
  assert.doesNotMatch(zh.freeLede, /会员跟随此地址/);
  // Plus copy stays unchanged for active PLUS and cross-channel read-only.
  assert.equal(
    en.lede,
    "Send photos and voice messages. Receiving is always free. Membership follows this address.",
  );
  assert.equal(
    zh.lede,
    "可发送图片与语音消息。接收永远免费。会员跟随此地址。",
  );
  // CSS: neutral hero/title by default, brass only on active PLUS, and a
  // separate neutral status + upgrade heading.
  assert.match(css, /\.membership-badge-row\s*\{[^}]*flex-wrap:\s*wrap;/);
  assert.match(css, /\.membership-title\s*\{[^}]*color:\s*var\(--text\);/);
  assert.match(
    css,
    /\.membership-card\.plus \.membership-title\s*\{\s*color:\s*var\(--warn-ink\);\s*\}/,
  );
  assert.match(css, /\.membership-renew\s*\{[^}]*color:\s*var\(--warn-ink\);/);
  assert.match(
    css,
    /\.membership-renew\.neutral\s*\{[^}]*font-size:\s*13px;[^}]*color:\s*var\(--text-muted\);/,
  );
  assert.match(
    css,
    /\.membership-upgrade-heading\s*\{[^}]*font-size:\s*15px;[^}]*font-weight:\s*600;[^}]*color:\s*var\(--text\);/,
  );
});

test("membership i18n has en/zh parity and high-fidelity copy", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    const a = en[key];
    const b = zh[key];
    if (typeof a === "function") {
      assert.equal(typeof b, "function", `${key} parity`);
    } else {
      assert.equal(typeof a, typeof b, `${key} parity`);
      assert.ok(String(a).length > 0 && String(b).length > 0, `${key} non-empty`);
    }
  }
  assert.equal(membershipStrings("en").pageTitle, "Membership");
  assert.equal(membershipStrings("zh-Hans").pageTitle, "会员");
  assert.equal(en.badgeFree, "FREE");
  assert.equal(en.badgePlus, "PLUS");
  assert.equal(en.badgeProcessing, "PROCESSING");
  assert.equal(en.badgeChecking, "CHECKING");
  assert.equal(zh.badgeProcessing, "PROCESSING");
  assert.equal(en.planAnnualLabel, "Annual");
  assert.equal(en.planQuarterlyLabel, "Quarterly");
  assert.equal(zh.planAnnualLabel, "年度订阅");
  assert.equal(zh.planQuarterlyLabel, "季度订阅");
  assert.equal(en.subscribeWithPrice("US$359.99"), "Subscribe — US$359.99");
  assert.equal(en.switchToAnnualWithPrice("US$359.99"), "Switch to annual — US$359.99");
  assert.equal(en.switchToQuarterlyWithPrice("US$105.99"), "Switch to quarterly — US$105.99");
  assert.equal(zh.switchToAnnualWithPrice("US$359.99"), "切换到年度订阅 — US$359.99");
  assert.equal(zh.switchToQuarterlyWithPrice("US$105.99"), "切换到季度订阅 — US$105.99");
  assert.equal(en.purchaseFailed, "Purchase didn’t complete. Please try again.");
  assert.equal(zh.purchaseFailed, "购买未完成，请重试。");
  assert.equal(
    en.offlineNote,
    "Offline — purchases and Restore need a connection.",
  );
  assert.equal(zh.offlineNote, "离线：购买与恢复需要联网。");
  assert.equal(en.confirmingTitle, "Membership activated. Syncing your access…");
  assert.equal(zh.confirmingTitle, "会员开通成功，正在同步权益…");
  assert.equal(en.awaitingTitle, "Purchase pending approval");
  assert.equal(zh.awaitingTitle, "购买正在等待批准");
  assert.equal(
    en.awaitingNotApproved,
    "The pending request wasn’t approved. You weren’t charged; you can subscribe again.",
  );
  assert.equal(
    zh.awaitingNotApproved,
    "待批准请求未完成，未扣款，可重新订阅。",
  );
  assert.equal(en.restoreStagedNotice, "Restore started. Confirmation will retry automatically.");
  assert.equal(zh.restoreStagedNotice, "已开始恢复购买，确认将自动重试。");
  assert.equal(
    en.restoreNone,
    "No purchases to restore. If the original account was deleted, cancel the current subscription in the store and subscribe again.",
  );
  assert.equal(
    zh.restoreNone,
    "没有可恢复的购买。若原账号已删除，请在商店取消当前订阅后重新订阅。",
  );
  assert.equal(en.restoreActive, "Membership active.");
  assert.equal(zh.restoreActive, "会员已生效。");
  assert.equal(en.renewUnknownNote, "Renewal and cancellation are managed by the App Store.");
  assert.equal(
    zh.manageNoteAutoRenewOff,
    "自动续订已关闭；如需重新开启，请在 App Store 中管理。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。",
  );
  assert.equal(
    membershipErrorStrings("MEMBERSHIP_CONFLICT", "en"),
    en.errorConflict,
  );
  assert.equal(membershipErrorStrings("INVALID_INPUT", "zh-Hans"), zh.errorValidation);
  assert.equal(membershipErrorStrings("APPSTORE_UNAVAILABLE", "en"), en.errorUnavailable);
  assert.equal(membershipErrorStrings("NETWORK", "en"), en.errorNetwork);
  assert.equal(membershipErrorStrings("UNKNOWN_CODE", "en"), en.errorGeneric);
  assert.equal(
    membershipPlatformNote("ios", en),
    null,
  );
  assert.equal(membershipPlatformNote("android", en), en.androidNote);
  assert.equal(membershipPlatformNote("macos", zh), zh.desktopNote);
  assert.equal(
    formatMembershipDateWithZone(Date.parse("2026-12-20T11:03:05Z"), en, "Asia/Shanghai"),
    "2026-12-20 19:03 (UTC+8)",
  );
  // Constants must stay aligned between state and product constants.
  assert.equal(MEMBERSHIP_CONFIRM_POLL_DELAYS_MS[0], 0);
  assert.equal(PENDING_DRAIN_RETRY_DELAYS_MS.at(-1), 300_000);
  // i18n contains no hardcoded price or URL.
  assert.doesNotMatch(i18n, /US\$\d|¥\d|https?:\/\//);
});

test("Android membership page hides App Store/Apple copy and shows Google Play read-only note", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  for (const t of [en, zh]) {
    const note = membershipPlatformNote("android", t);
    assert.ok(note && /Google Play/.test(note), "Android note names Google Play");
    assert.doesNotMatch(note, /App Store|Apple ID/);
  }
  assert.match(page, /const iosStore = platform === "ios";/);
  // FREE purchase/restore/Apple hints live only in the iOSStore branch.
  const freeStart = page.indexOf('{top === "FREE" ?');
  const plusStart = page.indexOf('{top === "PLUS" && status ?');
  const freeBranch = page.slice(freeStart, plusStart);
  assert.match(
    freeBranch,
    /iosStore \? \([\s\S]*?t\.restoreHint[\s\S]*?\) : \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\)/,
  );
  // PLUS: StoreKit manage/pill/change gating includes iOS host only.
  assert.match(
    page,
    /const managed =\s*iosStore && active && status\s*\? membershipStoreKitManaged\(status, now, controller\.products\)\s*: false;/,
  );
  assert.match(page, /processing\.authNote && !iosStore/);
  assert.match(
    page,
    /crossChannelReadOnly\s*\? channelNote\s*:\s*iosStore\s*\? t\.currentPlanUnknownNote\s*:\s*platformNote \|\| t\.desktopNote/,
  );
  // Footer on Android uses the Google Play note only in PROCESSING; FREE and
  // PLUS already render platformNote in their body, so the footer must not
  // duplicate it. The footer paragraph is conditional on a non-empty note.
  const footerExpr = page.slice(
    page.indexOf("const footerNote ="),
    page.indexOf("const showFooter ="),
  );
  assert.match(
    footerExpr,
    /platform === "android"\s*\?\s*top === "PROCESSING"\s*\?\s*platformNote\s*:\s*""/,
  );
  assert.match(footerExpr, /t\.renewUnknownNote/);
  assert.match(footerExpr, /t\.autoRenewNote/);
  assert.match(
    page,
    /\{footerNote \? \(\s*<p className="membership-note">\{footerNote\}<\/p>\s*\) : null\}/,
  );
  // Android FREE body renders one platformNote; PLUS body renders one, and
  // PROCESSING renders none in the body but one through the footer.
  assert.match(
    freeBranch,
    /\) : \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\)/,
  );
  assert.match(
    page,
    /\{platformNote \? \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\) : null\}/,
  );
  // Footer note for FREE/PLUS on Android is empty, so only one note shows.
  assert.doesNotMatch(
    footerExpr,
    /platform === "android"\s*\?\s*platformNote\s*:/,
  );
  // Android platform notes never mention the App Store or Apple account.
  for (const t of [en, zh]) {
    assert.doesNotMatch(t.androidNote, /App Store|Apple ID/);
    assert.match(t.androidNote, /Google Play/);
  }
});

test("P2-1 awaiting-not-approved copy: FREE offers subscribe again, PLUS switch stays short", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.match(en.awaitingNotApproved, /subscribe again/i);
  assert.doesNotMatch(en.awaitingNotApprovedSwitch, /subscribe again/i);
  assert.match(zh.awaitingNotApproved, /可重新订阅/);
  assert.doesNotMatch(zh.awaitingNotApprovedSwitch, /可重新订阅/);
  assert.match(
    page,
    /store\.notice === "awaitingNotApproved"[\s\S]*?active[\s\S]*?t\.awaitingNotApprovedSwitch[\s\S]*?: t\.awaitingNotApproved/,
  );
});

test("P3-2 quarterly PLUS with unknown autoRenew shows no pill and generic App Store note", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.renewUnknownNote, "Renewal and cancellation are managed by the App Store.");
  assert.equal(zh.renewUnknownNote, "续订与取消由 App Store 管理。");
  const footerExpr = page.slice(
    page.indexOf("const footerNote ="),
    page.indexOf("const showFooter ="),
  );
  // The footer note keys off autoRenew/managed, never the plan branch.
  assert.doesNotMatch(footerExpr, /quarterly|currentPlan|tier/);
  assert.match(footerExpr, /status\?\.autoRenew !== true/);
  // Strict comparisons mean undefined (unknown) matches neither pill.
  assert.match(page, /showAutoRenewStatus && status\.autoRenew === true \?/);
  assert.match(page, /showAutoRenewStatus && status\.autoRenew === false \?/);
  // P3-1 exact 1440-minute carry is covered in membershipFlows; also assert
  // the helper source has the one-day zero-hour branch.
  assert.match(i18n, /days === 1 && remainingHours > 0/);
  assert.match(i18n, /if \(days === 1\) \{\s*return t\.relativeOneDay;/);
});

test("membership page cold-start ended notice renders for expired/revoked FREE and not never-subscribed", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  const expired = createMembershipStore();
  expired.apply(
    { active: false, until: 900, tier: "quarterly", source: "ios" },
    1_000,
  );
  assert.equal(membershipTopState(expired, 1_000), "FREE");
  assert.equal(expired.notice, "membershipEnded");
  assert.equal(membershipNoticeText(expired.notice, en), en.membershipEnded);
  assert.equal(membershipNoticeText(expired.notice, zh), zh.membershipEnded);
  assert.equal(zh.membershipEnded, "会员已到期，可重新订阅。");

  const revoked = createMembershipStore();
  revoked.apply(
    { active: false, until: 0, tier: "", source: "ios" },
    1_000,
  );
  assert.equal(membershipTopState(revoked, 1_000), "FREE");
  assert.equal(revoked.notice, "membershipEnded");

  const never = createMembershipStore();
  never.apply(
    { active: false, until: 0, tier: "", source: "" },
    1_000,
  );
  assert.equal(membershipTopState(never, 1_000), "FREE");
  assert.equal(never.notice, null);
  assert.equal(membershipNoticeText(never.notice, en), "");

  // The page keeps both local expiry triggers: the 30s tick and the until timer.
  assert.match(
    page,
    /const timer = setInterval\(\(\) => \{[\s\S]*?const next = Date\.now\(\);[\s\S]*?setNow\(next\);[\s\S]*?store\.expireIfDue\(next\);[\s\S]*?\}, 30_000\);/,
  );
  assert.match(
    page,
    /const delay = Math\.min\(\s*Math\.max\(0, untilMs - Date\.now\(\)\),\s*86_400_000,\s*\);/,
  );
  assert.match(
    page,
    /const timer = setTimeout\(\(\) => \{[\s\S]*?const next = Date\.now\(\);[\s\S]*?setNow\(next\);[\s\S]*?store\.expireIfDue\(next\);[\s\S]*?\}, delay\);/,
  );
  assert.match(
    page,
    /\{\(top === "FREE" \|\| top === "PLUS"\) && noticeText \? \(\s*<p className="membership-note" role="status">\s*\{noticeText\}\s*<\/p>\s*\) : null\}/,
  );
});

test("membership page hides store notices during PROCESSING and keeps FREE expiry notice", () => {
  const guard = '{(top === "FREE" || top === "PLUS") && noticeText ? (';
  const noticeStart = page.indexOf(guard);
  assert.ok(noticeStart > 0, "noticeText is gated to FREE/PLUS top states");
  const noticeEnd = page.indexOf(") : null}", noticeStart);
  const noticeBlock = page.slice(noticeStart, noticeEnd);
  assert.match(
    noticeBlock,
    /className="membership-note" role="status"\s*>\s*\{noticeText\}/,
  );
  // The notice expression still covers expired, approval-ended and
  // no-restore notices while the store keeps its notice state.
  const exprStart = page.indexOf("const noticeText =");
  const exprEnd = page.indexOf("const bannerText =", exprStart);
  assert.ok(exprStart > 0 && exprEnd > exprStart);
  const noticeExpr = page.slice(exprStart, exprEnd);
  assert.match(
    noticeExpr,
    /store\.notice === "membershipEnded"[\s\S]*?t\.membershipEnded/,
  );
  assert.match(
    noticeExpr,
    /store\.notice === "awaitingNotApproved"[\s\S]*?t\.awaitingNotApprovedSwitch[\s\S]*?: t\.awaitingNotApproved/,
  );
  assert.match(
    noticeExpr,
    /store\.notice === "restoreNone"[\s\S]*?t\.restoreNone/,
  );
  // PROCESSING renders its sync card and never the notice text.
  const processingStart = page.indexOf('{top === "PROCESSING" && processing ?');
  const processingEnd = page.indexOf('{top === "FREE" ?', processingStart);
  assert.ok(processingStart > 0 && processingEnd > processingStart);
  const processingBlock = page.slice(processingStart, processingEnd);
  assert.match(processingBlock, /membership-sync-card/);
  assert.doesNotMatch(processingBlock, /noticeText|membershipEnded/);
  assert.equal(
    page.split("{noticeText}").length - 1,
    1,
    "noticeText has a single gated render site",
  );
  // Paywall no longer surfaces transaction/restore store notices; only
  // read-only entitlement, processing status and errors on the page remain.
  assert.doesNotMatch(paywall, /noticeText|store\.notice|restoreNone/);
});

test("P2-1 membership page keeps store notices while ChatScreen drops paywall flow toasts", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(membershipNoticeText("restoreNone", en), en.restoreNone);
  assert.equal(membershipNoticeText("restoreNone", zh), zh.restoreNone);
  assert.equal(membershipNoticeText("membershipEnded", en), en.membershipEnded);
  assert.equal(
    membershipNoticeText("awaitingNotApproved", en, false),
    en.awaitingNotApproved,
  );
  assert.equal(
    membershipNoticeText("awaitingNotApproved", en, true),
    en.awaitingNotApprovedSwitch,
  );
  assert.equal(membershipNoticeText(null, en), "");
  assert.match(
    page,
    /store\.notice === "restoreNone"[\s\S]*?t\.restoreNone/,
  );
  assert.doesNotMatch(paywall, /store\.notice|noticeText|membershipNoticeText/);
  // ChatScreen no longer contains the legacy StoreKit flow handlers or the
  // old paywall product/result wiring; navigation uses onOpenMembership.
  assert.doesNotMatch(
    chat,
    /purchaseFromPaywall|restoreFromPaywall|retryPaywallMembership/,
  );
  assert.doesNotMatch(chat, /purchaseMembershipPlan\(|restoreMembershipPurchases\(/);
  assert.doesNotMatch(
    chat,
    /paywallProducts|paywallResultRef|membership\.banner|membershipT\.restored|membershipT\.purchaseStagedNotice|membershipT\.restoreStagedNotice/,
  );
  assert.doesNotMatch(chat, /onUpgrade=|onRestore=/);
  assert.match(chat, /onOpenMembership=\{onOpenMembership\}/);
  assert.match(chat, /canViewPlans=\{membershipCanPurchase\}/);
  // Contracts carry the optional non-sensitive permanent failure signal.
  assert.match(
    i18n,
    /restoreNone:\s*"No purchases to restore\. If the original account was deleted, cancel the current subscription in the store and subscribe again\."/,
  );
});

test("membership page shows the address-binding warning in FREE and PLUS in both locales", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(
    en.addressBindingNote,
    "Subscription benefits are bound to this address. After deleting your server account or changing addresses, the original subscription can’t be restored or used; cancel it in the store before subscribing again.",
  );
  assert.equal(
    zh.addressBindingNote,
    "订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法恢复或使用；再订阅前请先在商店取消当前订阅。",
  );
  const render =
    /\{top === "FREE" \|\| top === "PLUS" \? \(\s*<p className="membership-note">\{t\.addressBindingNote\}<\/p>\s*\) : null\}/;
  assert.match(page, render);
  const noteAt = page.indexOf("{t.addressBindingNote}");
  const freeAt = page.indexOf('{top === "FREE" ?');
  assert.ok(
    noteAt > 0 && noteAt < freeAt,
    "the warning renders before FREE plan cards, subscribe and restore",
  );
  // The existing store-notice gate stays intact and single-sited.
  assert.match(page, /\{\(top === "FREE" \|\| top === "PLUS"\) && noticeText \?/);
  assert.equal(page.split("{noticeText}").length - 1, 1);
});

test("manual membership conflicts retain the localized 409 copy and error render path", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(
    en.errorConflict,
    "This subscription is linked to another account and can’t be moved here. If the original account was deleted, cancel this subscription in the App Store first, then subscribe again. Otherwise, sign in with the original account or restore purchases.",
  );
  assert.equal(
    zh.errorConflict,
    "该订阅已绑定另一个账号，无法迁移到当前账号。若原账号已删除，请先在 App Store 取消当前订阅，再重新订阅；否则请用原账号登录或恢复购买。",
  );
  assert.equal(membershipErrorStrings("MEMBERSHIP_CONFLICT", "en"), en.errorConflict);
  assert.equal(
    membershipErrorStrings("MEMBERSHIP_CONFLICT", "zh-Hans"),
    zh.errorConflict,
  );
  assert.match(page, /store\.error[\s\S]*?membershipErrorStrings\(store\.error\.code, t\.locale\)/);
  assert.match(page, /\{errorText \? \(\s*<div className="membership-notice" role="alert">/);
});

test("cross-channel PLUS is read-only and uses source-aware channel notes", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(membershipPurchaseChannel("ios"), "app_store");
  for (const source of ["google_play", "android", " GOOGLE_PLAY "]) {
    assert.equal(membershipPurchaseChannel(source), "google_play");
  }
  for (const source of ["", "web", "manual", "unknown", undefined, null]) {
    assert.equal(membershipPurchaseChannel(source), "unknown");
  }
  assert.equal(
    en.appStoreChannelNote,
    "This membership was purchased through the App Store. To manage or cancel it, use the App Store on an iOS device.",
  );
  assert.equal(
    zh.appStoreChannelNote,
    "此会员通过 App Store 订阅，管理或取消请在 iOS 设备的 App Store 中操作。",
  );
  assert.equal(
    en.googlePlayChannelNote,
    "This membership was purchased through Google Play. To manage or cancel it, use Google Play on an Android device.",
  );
  assert.equal(
    zh.googlePlayChannelNote,
    "此会员通过 Google Play 订阅，管理或取消请在 Android 设备的 Google Play 中操作。",
  );
  assert.equal(
    en.managedChannelNote,
    "This membership is managed by the purchase channel. This device shows the current status only.",
  );
  assert.equal(
    zh.managedChannelNote,
    "此会员由购买渠道管理，本设备仅显示当前状态。",
  );
  for (const t of [en, zh]) {
    assert.equal(membershipChannelNote("ios", t), t.appStoreChannelNote);
    assert.equal(membershipChannelNote("google_play", t), t.googlePlayChannelNote);
    assert.equal(membershipChannelNote("android", t), t.googlePlayChannelNote);
    assert.equal(membershipChannelNote("web", t), t.managedChannelNote);
    assert.equal(membershipChannelNote("", t), t.managedChannelNote);
    assert.equal(membershipChannelNote("other", t), t.managedChannelNote);
  }

  // Cross-channel matrix is gated by source and host; only an iOS host with
  // source ios keeps the existing managed path.
  assert.match(
    page,
    /const channel = membershipPurchaseChannel\(status\?\.source\);/,
  );
  assert.match(
    page,
    /const crossChannelReadOnly =\s*top === "PLUS" &&\s*active &&\s*status !== undefined &&\s*!managed &&\s*!\(iosStore && channel === "app_store"\);/,
  );
  assert.match(
    page,
    /const managed =\s*iosStore && active && status\s*\? membershipStoreKitManaged\(status, now, controller\.products\)\s*: false;/,
  );
  // Cross-channel read-only shows plan, expiry, optional remaining and a
  // read-only auto-renew pill; manage/change/sync cards stay gated on managed.
  assert.match(
    page,
    /!serverHasPending &&\s*!operation &&\s*!crossChannelReadOnly \? \(/,
  );
  assert.match(page, /showAutoRenewStatus && status\.autoRenew === true \?/);
  assert.match(page, /showAutoRenewStatus && status\.autoRenew === false \?/);
  assert.match(page, /remaining && showAutoRenewStatus/);
  assert.match(page, /\{managed && !crossChannelReadOnly \? \([\s\S]*?membership-manage-button/);
  assert.match(page, /\{!managed \|\| crossChannelReadOnly \? null : operation \?/);
  assert.match(page, /\{manageOpen && managed && !crossChannelReadOnly \? \(/);
  assert.match(page, /const showAutoRenewStatus = managed \|\| crossChannelReadOnly;/);
  // Channel note replaces the old platform-only note in PLUS; footer App
  // Store renewal copy is suppressed for cross-channel read-only states.
  assert.match(
    page,
    /const channelNote =\s*crossChannelReadOnly && status\s*\? membershipChannelNote\(status\.source, t\)\s*: "";/,
  );
  assert.match(
    page,
    /const plusNote = crossChannelReadOnly\s*\? currentPlan === null\s*\? ""\s*: channelNote\s*: platformNote;/,
  );
  assert.match(page, /\{plusNote \? \(\s*<p className="membership-note">\{plusNote\}<\/p>\s*\) : null\}/);
  const footerExpr = page.slice(
    page.indexOf("const footerNote ="),
    page.indexOf("const showFooter ="),
  );
  assert.match(footerExpr, /crossChannelReadOnly\s*\?\s*""/);
  // FREE keeps the existing Android note and purchase/unavailable behavior.
  const freeBranch = page.slice(
    page.indexOf('{top === "FREE" ?'),
    page.indexOf('{top === "PLUS" && status ?'),
  );
  assert.match(freeBranch, /platformNote/);
  assert.match(freeBranch, /t\.purchaseUnavailable/);
  assert.match(page, /const platformNote =\s*platform === "android"\s*\? t\.androidNote/);
});
