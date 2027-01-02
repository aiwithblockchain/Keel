import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  MEMBERSHIP_STRINGS,
  formatMembershipDateLocal,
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
const accountPage = read("AccountPage.tsx");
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
    /\bfree \? \(\s*canViewPlans && onOpenMembership \? \([\s\S]*?t\.paywallViewPlans[\s\S]*?t\.paywallNotNow[\s\S]*?\) : \([\s\S]*?\{t\.close\}/,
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
  assert.match(page, /const topRaw = membershipTopState\(store, now\);/);
  assert.match(page, /const pageState: MembershipPageState = canPurchase/);
  assert.match(page, /membershipStoreKitManaged\(status, now, controller\.products\)/);
  // FREE layer only: plans and subscribe; the restore entry is not rendered
  // on the purchasable FREE page (user request 2026-12-31).
  assert.match(page, /\{top === "FREE" && !neutralHero \?/);
  assert.doesNotMatch(page, /membership-restore-link|membership-restore-hint/);
  assert.doesNotMatch(page, /t\.restoreHint|\bt\.restore\b|controller\.restore/);
  assert.match(page, /disabled=\{!purchaseReady\}/);
  assert.match(page, /!store\.purchaseBlocked/);
  assert.match(page, /selectedProductMissing/);
  assert.match(page, /role="radiogroup"/);
  assert.match(page, /tabIndex=\{selected \? 0 : -1\}/);
  assert.match(page, /data-plan=\{id\}/);
  // PROCESSING lightweight page has no plans/actions.
  assert.match(page, /\{top === "PROCESSING" && processing \?/);
  const processingStart = page.indexOf('top === "PROCESSING" && processing');
  const processingCard = page.slice(
    processingStart,
    page.indexOf('{top === "FREE" && !neutralHero ?', processingStart),
  );
  assert.match(processingCard, /membership-sync-card/);
  assert.doesNotMatch(processingCard, /plan-card|restore-link|subscribe/);
  // PLUS: merged account card always; no subscribe button; at most one change entry.
  assert.match(page, /\{top === "PLUS" && status \?/);
  const plusCardStart = page.indexOf('className="membership-account-card"');
  const freeStartForPlus = page.indexOf('{top === "FREE" && !neutralHero ?', plusCardStart);
  assert.ok(plusCardStart > 0 && plusCardStart < freeStartForPlus);
  const plusCard = page.slice(
    page.lastIndexOf("<section", plusCardStart),
    page.indexOf("{!neutralHero && errorText ?", plusCardStart),
  );
  assert.doesNotMatch(plusCard, /\bt\.subscribe\b|subscribeWithPrice/);
  assert.match(page, /\{showAutoRenewStatus && status\.autoRenew === true \?/);
  assert.match(page, /showAutoRenewStatus && status\.autoRenew === false \?/);
  assert.match(page, /t\.renewUnknownNote/);
  // Remaining time renders only when auto-renew is off; auto-renew on shows
  // the "renews on expiry" line with no countdown.
  assert.match(page, /t\.autoRenewOnLine/);
  assert.match(
    page,
    /showAutoRenewStatus && status\.autoRenew === false \?[\s\S]*?remaining[\s\S]*?membership-renew-note warn/,
  );
  assert.doesNotMatch(page, /remaining && showAutoRenewStatus/);
  assert.match(
    page,
    /\{managed && !crossChannelReadOnly \? \([\s\S]*?disabled=\{!canPurchase\}[\s\S]*?openManage/,
  );
  // Pending server change: pending card with hint line, no disabled button/CTA.
  assert.match(page, /const pendingTarget =/);
  assert.match(page, /serverPendingPlan\s*&&\s*serverPendingPlan !== currentPlan/);
  assert.doesNotMatch(page, /localPending/);
  assert.match(page, /pendingPlanChangeText\(/);
  const pendingBranch = page.slice(
    page.indexOf(") : pendingTarget ? ("),
    page.indexOf(") : currentPlan &&"),
  );
  assert.match(pendingBranch, /className="membership-change-card"/);
  assert.match(pendingBranch, /className="membership-change-head"/);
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
  assert.match(page, /t\.switchToAnnual/);
  assert.match(page, /t\.switchToQuarterly/);
  assert.doesNotMatch(page, /switchToPlanWithPrice/);
  assert.match(page, /t\.switchRuleDowngrade/);
  assert.match(page, /t\.switchRuleUpgrade/);
  assert.match(page, /t\.switchRulesToggle/);
  assert.match(page, /t\.switchRules/);
  assert.match(page, /currentPlan === null[\s\S]*?currentPlanUnknownNote/);
  // B6: non-managed entitlement is read-only (no operation/pending/change).
  assert.match(page, /\{!managed \|\| crossChannelReadOnly \? null : operation \?/);
  // Date formatting and expiry timers.
  assert.match(page, /formatMembershipDateLocal\(until, t\)/);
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

test("PLUS change-plan switch button carries the tonal .secondary.membership-switch-btn affordance", () => {
  const changeAt = page.indexOf(
    'className="membership-change-card"',
    page.indexOf(") : currentPlan &&"),
  );
  const disclosureAt = page.indexOf('className="membership-disclosure"', changeAt);
  assert.ok(changeAt > 0 && disclosureAt > changeAt, "change card branch missing");
  const card = page.slice(changeAt, disclosureAt);
  assert.match(
    card,
    /<button\s*className="secondary membership-switch-btn"\s*type="button"\s*disabled=\{\s*!canPurchase \|\| offline \|\| !mobileStore \|\| store\.purchaseBlocked\s*\}\s*onClick=\{\(\) => void controller\.purchase\(otherPlan\)\}\s*>/,
  );
  const buttonEnd = card.indexOf("</button>");
  assert.ok(buttonEnd > 0, "switch button closing tag missing");
  const button = card.slice(0, buttonEnd);
  assert.match(
    button,
    /<svg\s*className="membership-switch-icon"\s*viewBox="0 0 24 24"\s*aria-hidden="true"[\s\S]*?<path d="M7 7h11m0 0-3\.2-3\.2M18 7l-3\.2 3\.2M17 17H6m0 0 3\.2-3\.2M6 17l3\.2 3\.2" \/>\s*<\/svg>/,
  );
  assert.match(
    button,
    /<span className="membership-switch-label">\s*<span className="membership-switch-action">\s*\{otherPlan === "annual" \? t\.switchToAnnual : t\.switchToQuarterly\}\s*<\/span>/,
  );
  assert.match(button, /<span className="sr-only">, <\/span>/);
  assert.match(
    button,
    /<span className="membership-switch-terms">\s*<span className="membership-switch-price">\{planPrice\(otherPlan\) \?\? ""\}<\/span>\{" "\}\s*<span className="membership-switch-period">\s*\{otherPlan === "annual" \? t\.periodAnnual : t\.periodQuarterly\}\s*<\/span>/,
  );
  assert.doesNotMatch(button, /switchToPlanWithPrice/);
  assert.match(
    button,
    /otherPlan === "annual" \? t\.switchToAnnual : t\.switchToQuarterly/,
  );
  assert.match(
    button,
    /otherPlan === "annual" \? t\.periodAnnual : t\.periodQuarterly/,
  );
  // Only the leading switch icon: no trailing chevron inside the button.
  assert.equal((button.match(/<svg/g) ?? []).length, 1);
  assert.doesNotMatch(button, /chevron|arrow|→|›/);
  // Base rule carries .secondary (0,2,0) so styles.css .secondary cannot win;
  // no bare single-class base rule exists.
  assert.match(
    css,
    /\.secondary\.membership-switch-btn\s*\{[^}]*border-color:\s*var\(--text-muted\);[^}]*background:\s*var\(--surface-2\);[^}]*color:\s*var\(--text\);[^}]*font-weight:\s*600;/,
  );
  assert.doesNotMatch(css, /(?:^|\n)\.membership-switch-btn\s*\{/);
  assert.match(
    css,
    /@media \(hover: hover\) and \(pointer: fine\)\s*\{\s*\.secondary\.membership-switch-btn:hover:not\(:disabled\)\s*\{\s*border-color:\s*var\(--text\);\s*\}\s*\}/,
  );
  assert.match(
    css,
    /\.membership-page \.membership-switch-btn:disabled\s*\{[^}]*opacity:\s*1;[^}]*background:\s*transparent;[^}]*border-color:\s*var\(--line\);[^}]*color:\s*var\(--text-muted\);[^}]*cursor:\s*not-allowed;/,
  );
  // 0.3.84 two-line label: column flex label, lighter terms line, nowrap period.
  const labelRule = css.match(/\.membership-switch-label\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(labelRule, /min-width:\s*0/);
  assert.match(labelRule, /display:\s*inline-flex/);
  assert.match(labelRule, /flex-direction:\s*column/);
  assert.match(labelRule, /align-items:\s*center/);
  assert.match(labelRule, /row-gap:\s*2px/);
  assert.match(labelRule, /overflow-wrap:\s*normal/);
  assert.doesNotMatch(labelRule, /overflow-wrap:\s*anywhere/);
  const termsRule = css.match(/\.membership-switch-terms\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(termsRule, /font-size:\s*14px/);
  assert.match(termsRule, /line-height:\s*1\.35/);
  assert.match(termsRule, /font-weight:\s*600/);
  assert.match(termsRule, /color:\s*var\(--text-body\)/);
  assert.match(
    css,
    /\.membership-switch-period\s*\{[^}]*white-space:\s*nowrap;[^}]*\}/,
  );
  assert.match(
    css,
    /\.membership-switch-price\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*\}/,
  );
  assert.match(
    css,
    /\.membership-page \.membership-switch-btn:disabled \.membership-switch-terms\s*\{[^}]*color:\s*var\(--text-muted\);[^}]*\}/,
  );
});

test("settings root and account block stay in sync with top state and date helper", () => {
  assert.match(settings, /const membershipTop = membershipTopState\(membershipStore, Date\.now\(\)\);/);
  assert.match(settings, /const membershipPage = membershipController\.pageState\(Date\.now\(\)\);/);
  assert.match(
    settings,
    /const membershipProcessing =\s*membershipTop === "PROCESSING" \|\| membershipPage === "PROCESSING";/,
  );
  assert.match(settings, /membershipDisplayChecking/);
  assert.match(settings, /membershipTop === "CHECKING" \|\|/);
  assert.match(settings, /membershipTop === "CHECK_FAILED"/);
  assert.match(settings, /membershipAccountPhase/);
  assert.match(
    settings,
    /membershipCanUpgrade=\{\s*membershipCanPurchase && membershipPage === "FREE"\s*\}/,
  );
  assert.match(
    settings,
    /membershipPurchaseAllowed=\{\s*membershipPage === "FREE" \|\| membershipPage === "PLUS"\s*\}/,
  );
  assert.match(
    settings,
    /formatMembershipDate\(\s*membershipSnapshot\.status\.until,\s*membershipT\.locale,?\s*\)/,
  );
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
  // Shared page receives store/controller products, canPurchase, offline and
  // the support link route.
  assert.match(settings, /<MembershipPage[\s\S]*?products=\{membershipProducts\}/);
  assert.match(settings, /<MembershipPage[\s\S]*?offline=\{!membershipOnline\}/);
  assert.match(settings, /<MembershipPage[\s\S]*?onOpenSupport=\{\(\) =>/);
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

test("membership css adds semantic-token styling for the redesigned states", () => {
  for (const cls of [
    ".membership-badge.plus",
    ".membership-badge.processing",
    ".membership-status",
    ".membership-status-row",
    ".membership-status-text",
    ".membership-status-sub",
    ".membership-upgrade",
    ".membership-section-title",
    ".membership-benefit",
    ".membership-plan-head",
    ".membership-plan-radio",
    ".membership-price-row",
    ".membership-price",
    ".membership-period",
    ".membership-auto-renew",
    ".membership-account-card",
    ".membership-account-head",
    ".membership-account-status",
    ".membership-account-title",
    ".membership-account-detail",
    ".membership-plan-line",
    ".membership-until",
    ".membership-renew-line",
    ".membership-renew-note",
    ".membership-renew-note.warn",
    ".membership-pill",
    ".membership-pill.on",
    ".membership-pill.off",
    ".membership-change-card",
    ".membership-change-head",
    ".membership-change-rule",
    ".secondary.membership-switch-btn",
    ".membership-switch-icon",
    ".membership-switch-label",
    ".membership-page .membership-switch-btn:disabled",
    ".change-tag.pending",
    ".change-text",
    ".change-hint",
    ".membership-footnote",
    ".membership-disclosure",
    ".membership-disclosure-toggle",
    ".membership-disclosure-panel",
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
    ".membership-conflict-card",
  ]) {
    assert.ok(css.includes(cls), `missing CSS rule ${cls}`);
  }
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?membership-sync-ring/);
  assert.doesNotMatch(css, /(?:#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\()/);
  assert.doesNotMatch(css, /var\(--navy/);
  // Old warn-tinted / duplicated classes are gone.
  assert.doesNotMatch(css, /\.membership-card\.plus/);
  assert.doesNotMatch(css, /\.membership-current-card|\.membership-current-plan|\.membership-remaining/);
  assert.doesNotMatch(css, /\.change-card\b|\.change-card-head|\.change-rules/);
  assert.doesNotMatch(css, /\.plan-price\b|\.plan-card strong/);
});

test("membership state area branches into FREE strip, PLUS account card and neutral card", () => {
  // FREE compact status strip.
  assert.match(
    page,
    /\{top === "FREE" && !neutralHero \? \(\s*<div className="membership-status">\s*<div className="membership-status-row">\s*<span className="membership-badge">\{t\.badgeFree\}<\/span>\s*<span className="membership-status-text">\{t\.freeStatus\}<\/span>/,
  );
  assert.match(
    page,
    /\{statusSubText \? \(\s*<p className="membership-status-sub" role="status">\s*\{statusSubText\}\s*<\/p>\s*\) : null\}/,
  );
  // PLUS merged account card: PLUS badge, active status, pill, 26/700 title,
  // benefit, detail divider, plan/until/renew lines and primary manage action.
  const cardStart = page.indexOf('className="membership-account-card"');
  const cardEnd = page.indexOf("{!neutralHero && errorText ?", cardStart);
  assert.ok(cardStart > 0 && cardEnd > cardStart, "PLUS account card slice exists");
  const card = page.slice(page.lastIndexOf("<section", cardStart), cardEnd);
  assert.match(card, /<span className="membership-badge plus">\{t\.badgePlus\}<\/span>/);
  assert.match(card, /<span className="membership-account-status">\{t\.activeStatus\}<\/span>/);
  assert.match(card, /className="membership-account-title"[\s\S]*?\{t\.plusTitle\}/);
  assert.match(card, /<p className="membership-benefit">\{t\.plusBenefit\}<\/p>/);
  assert.match(card, /className="membership-account-detail"/);
  assert.match(card, /className="membership-plan-line"/);
  assert.match(card, /className="membership-until"[\s\S]*?t\.memberUntil\(fullUntil\)/);
  assert.match(card, /className="membership-renew-line"/);
  assert.match(card, /className="primary"[\s\S]*?t\.manageSubscription/);
  assert.doesNotMatch(card, /t\.currentSubscription|t\.lede\b|t\.freeLede|t\.freeTitle/);
  // Neutral card title/badge for checking/processing/blocked states.
  assert.match(page, /\{neutralCard \? \(\s*<div className="membership-card">/);
  assert.match(page, /<h2 className="membership-title">\{t\.statusTitle\}<\/h2>/);
  assert.match(page, /const neutralCard = neutralHero \|\| \(top !== "FREE" && top !== "PLUS"\);/);
  assert.match(
    page,
    /const neutralBadgeText = neutralHero\s*\?\s*t\.badgeFree\s*:\s*top === "PROCESSING"\s*\?\s*t\.badgeProcessing\s*:\s*t\.badgeChecking;/,
  );
  // No legacy warn-tinted Plus card or hero vars remain.
  assert.doesNotMatch(page, /membership-card\$\{top === "PLUS"/);
  assert.doesNotMatch(page, /heroStatus|heroTitle|heroLede|membership-lede/);
  // Accent system: selected plan, recommended tag, PLUS badge and merged card
  // use accent tokens; warn is reserved for the auto-renew-off warning.
  assert.match(
    css,
    /\.plan-card\.selected\s*\{[^}]*border-color:\s*var\(--accent-ink\);[^}]*background:\s*var\(--accent-dim\);[^}]*box-shadow:\s*0 0 0 1px var\(--accent-ink\);/,
  );
  assert.match(css, /\.plan-tag\s*\{[^}]*color:\s*var\(--accent-ink\);/);
  assert.match(
    css,
    /\.membership-badge\.plus\s*\{[^}]*border-color:\s*var\(--accent-border-strong\);[^}]*background:\s*var\(--surface\);[^}]*color:\s*var\(--accent-ink\);/,
  );
  assert.match(
    css,
    /\.membership-account-card\s*\{[^}]*border:\s*1px solid var\(--accent-border-strong\);[^}]*background:\s*var\(--accent-dim\);/,
  );
  assert.match(css, /\.membership-renew-note\.warn\s*\{[^}]*color:\s*var\(--warn-ink\);/);
});

test("upgrade section renders inside the iOS FREE branch before the plan list", () => {
  const freeAt = page.indexOf('{top === "FREE" && !neutralHero ?');
  const upgradeAt = page.indexOf('className="membership-upgrade"', freeAt);
  const headingAt = page.indexOf("t.upgradeHeading", upgradeAt);
  const benefitAt = page.indexOf("t.plusBenefit", upgradeAt);
  const plansAt = page.indexOf('className="plan-wrap"', upgradeAt);
  const actionsAt = page.indexOf('className="membership-actions"', upgradeAt);
  const renewAt = page.indexOf("t.autoRenewNoteTerm", upgradeAt);
  assert.ok(
    freeAt > 0 &&
      upgradeAt > freeAt &&
      headingAt > upgradeAt &&
      benefitAt > headingAt &&
      plansAt > benefitAt &&
      actionsAt > plansAt &&
      renewAt > actionsAt,
    "upgrade heading → benefit → plan list → subscribe → auto-renew note",
  );
  assert.match(
    page,
    /<h3\s*className="membership-section-title"\s*id="membership-upgrade-title"\s*>\s*\{t\.upgradeHeading\}\s*<\/h3>/,
  );
  assert.match(page, /<p className="membership-benefit">\{t\.plusBenefit\}<\/p>/);
  assert.doesNotMatch(page, /membership-upgrade-heading|showUpgradeHeading/);
  assert.match(page, /const iosStore = platform === "ios";/);
  assert.doesNotMatch(page, /aria-live[^>]*membership-upgrade-title/);
});

test("redesigned copy and accent styles stay aligned with the design spec", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.freeStatus, "Not subscribed to Plus");
  assert.equal(zh.freeStatus, "尚未订阅 Plus");
  assert.equal(en.badgeFree, "Free plan");
  assert.equal(zh.badgeFree, "免费版");
  assert.equal(
    en.plusBenefit,
    "Send photos and voice messages. Receiving messages is always free.",
  );
  assert.equal(zh.plusBenefit, "发送图片和语音消息。接收消息永远免费。");
  assert.equal(en.statusTitle, "Membership status");
  assert.equal(zh.statusTitle, "会员状态");
  assert.equal(en.upgradeHeading, "Upgrade to Plus");
  assert.equal(zh.upgradeHeading, "升级到 Plus");
  assert.equal(
    en.bindingNoteShortFree,
    "Membership is tied to this address. If you change addresses or delete your server account, it can’t be restored.",
  );
  assert.equal(
    zh.bindingNoteShortFree,
    "订阅权益绑定当前地址；更换地址或删除服务端账号后无法恢复。",
  );
  assert.equal(
    en.bindingNoteShortPlus,
    "Your membership is tied to this address. If you change addresses or delete your server account, it can’t be restored. Manage your subscription in the App Store.",
  );
  assert.equal(
    zh.bindingNoteShortPlus,
    "会员绑定当前地址；更换地址或删除服务端账号后无法恢复。管理订阅请在 App Store 操作。",
  );
  assert.equal(en.detailsToggle, "Subscription details");
  assert.equal(zh.detailsToggle, "订阅说明");
  // Retired hero/lede copy is gone.
  for (const key of ["freeTitle", "freeLede", "lede"]) {
    assert.ok(!(key in en), `en.${key} retired`);
    assert.ok(!(key in zh), `zh.${key} retired`);
  }
  assert.doesNotMatch(en.plusBenefit, /Membership follows this address/);
  assert.doesNotMatch(zh.plusBenefit, /会员跟随此地址/);
  // CSS: neutral status strip, 20/700 section title, 16/400 benefit.
  assert.match(
    css,
    /\.membership-status\s*\{[^}]*background:\s*var\(--surface-2\);/,
  );
  assert.match(
    css,
    /\.membership-status-text\s*\{[^}]*font-size:\s*16px;[^}]*font-weight:\s*600;[^}]*color:\s*var\(--text-body\);/,
  );
  assert.match(
    css,
    /\.membership-section-title\s*\{[^}]*font-size:\s*20px;[^}]*font-weight:\s*700;[^}]*color:\s*var\(--text\);/,
  );
  assert.match(
    css,
    /\.membership-benefit\s*\{[^}]*font-size:\s*16px;[^}]*font-weight:\s*400;[^}]*color:\s*var\(--text-body\);/,
  );
  assert.match(
    css,
    /\.membership-title\s*\{[^}]*font-size:\s*20px;[^}]*font-weight:\s*700;[^}]*color:\s*var\(--text\);/,
  );
  assert.doesNotMatch(
    css,
    /\.membership-card\.plus|\.membership-renew\s*\{|\.membership-upgrade-heading|\.membership-lede/,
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
  assert.equal(en.badgeFree, "Free plan");
  assert.equal(zh.badgeFree, "免费版");
  assert.equal(en.badgePlus, "PLUS");
  assert.equal(en.badgeProcessing, "PROCESSING");
  assert.equal(en.badgeChecking, "CHECKING");
  assert.equal(zh.badgeProcessing, "PROCESSING");
  assert.equal(en.planAnnualLabel, "Annual");
  assert.equal(en.planQuarterlyLabel, "Quarterly");
  assert.equal(zh.planAnnualLabel, "年度订阅");
  assert.equal(zh.planQuarterlyLabel, "季度订阅");
  assert.equal(en.planAnnualSub, "Auto-renews every 12 months");
  assert.equal(zh.planAnnualSub, "每 12 个月自动续订");
  assert.equal(en.planQuarterlySub, "Auto-renews every 3 months");
  assert.equal(zh.planQuarterlySub, "每 3 个月自动续订");
  assert.equal(en.periodAnnual, "/ year");
  assert.equal(zh.periodAnnual, "/ 年");
  assert.equal(en.periodQuarterly, "/ 3 months");
  assert.equal(zh.periodQuarterly, "/ 3 个月");
  assert.equal(en.subscribeAnnualWithPrice("US$359.99"), "Subscribe to Annual · US$359.99 / year");
  assert.equal(
    en.subscribeQuarterlyWithPrice("US$105.99"),
    "Subscribe to Quarterly · US$105.99 / 3 months",
  );
  assert.equal(zh.subscribeAnnualWithPrice("US$359.99"), "订阅年度方案 · US$359.99 / 年");
  assert.equal(
    zh.subscribeQuarterlyWithPrice("US$105.99"),
    "订阅季度方案 · US$105.99 / 3 个月",
  );
  assert.equal(
    en.autoRenewNoteTerm("12 months"),
    "Auto-renews every 12 months. Cancel anytime in the App Store; access continues until the end of the current period.",
  );
  assert.equal(
    zh.autoRenewNoteTerm("3 个月"),
    "每 3 个月自动续订，可随时在 App Store 取消；取消后当前周期结束前仍可使用。",
  );
  assert.equal(en.autoRenewOnLine, "Renews automatically on expiry");
  assert.equal(zh.autoRenewOnLine, "到期后自动续订");
  assert.equal(en.memberUntil("Jan 2, 2027, 11:38 AM"), "Valid until Jan 2, 2027, 11:38 AM");
  assert.equal(zh.memberUntil("2027年1月2日 11:38"), "有效期至 2027年1月2日 11:38");
  assert.equal(en.switchToQuarterly, "Switch to Quarterly");
  assert.equal(en.switchToAnnual, "Switch to Annual");
  assert.equal(zh.switchToQuarterly, "切换到季度订阅");
  assert.equal(zh.switchToAnnual, "切换到年度订阅");
  assert.equal(
    en.switchRuleDowngrade,
    "Downgrades take effect at the end of the current period.",
  );
  assert.equal(zh.switchRuleDowngrade, "降级将在当前周期结束后生效。");
  assert.equal(en.switchRuleUpgrade, "Upgrades take effect immediately with proration.");
  assert.equal(zh.switchRuleUpgrade, "升级即时生效并按比例结算。");
  assert.equal(en.switchRulesToggle, "Change rules");
  assert.equal(zh.switchRulesToggle, "变更规则");
  assert.equal(
    en.switchRules,
    "Upgrades take effect immediately with proration; downgrades apply at the end of the current period. The App Store confirmation page is final.",
  );
  assert.equal(
    zh.switchRules,
    "升级即时生效并按比例结算；降级在当前周期结束后生效。最终以 App Store 确认页为准。",
  );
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
    "No purchases to restore. If this subscription belongs to another Keel account, it can’t be restored to the current account. Manage it in the App Store or sign in with the original Keel account.",
  );
  assert.equal(
    zh.restoreNone,
    "没有可恢复的购买。若此订阅属于另一个 Keel 账号，无法在当前账号恢复；请在 App Store 管理订阅或使用原 Keel 账号登录。",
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
    formatMembershipDateLocal(Date.parse("2026-12-20T11:03:05Z"), en, "Asia/Shanghai"),
    "Dec 20, 2026, 7:03 PM",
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
  // FREE purchase surfaces live only in the iOSStore branch; Android/desktop
  // keep the platformNote branch, and the purchasable FREE page no longer
  // renders a restore entry. The FREE status strip shares the top-state guard,
  // so the upgrade branch is the second FREE marker (after the PLUS card).
  const accountCardAt = page.indexOf('className="membership-account-card"');
  const freeStart = page.indexOf('{top === "FREE" && !neutralHero ?', accountCardAt);
  const plusSecondaryAt = page.indexOf('{top === "PLUS" && status ? (', freeStart);
  const freeBranch = page.slice(freeStart, plusSecondaryAt);
  assert.match(
    freeBranch,
    /iosStore \? \([\s\S]*?t\.subscribeAnnualWithPrice\(price\)[\s\S]*?t\.subscribeQuarterlyWithPrice\(price\)[\s\S]*?<\/section>\s*\)\s*:\s*\(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\)/,
  );
  assert.doesNotMatch(
    freeBranch,
    /membership-restore-link|membership-restore-hint|\bt\.restore\b|t\.restoreHint|controller\.restore/,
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
    /!neutralHero && platform === "android" && top === "PROCESSING"\s*\?\s*platformNote\s*:\s*""/,
  );
  assert.doesNotMatch(footerExpr, /autoRenewNote|renewUnknownNote/);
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

test("purchasable iOS FREE page drops the restore entry while keeping plans, subscribe and notices", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  const freeStart = page.indexOf(
    '{top === "FREE" && !neutralHero ?',
    page.indexOf('className="membership-account-card"'),
  );
  const plusSecondaryAt = page.indexOf('{top === "PLUS" && status ? (', freeStart);
  const freeBranch = page.slice(freeStart, plusSecondaryAt);
  // No restore button/hint/controller entry on the page at all.
  assert.doesNotMatch(page, /membership-restore-link|membership-restore-hint/);
  assert.doesNotMatch(page, /t\.restoreHint|\bt\.restore\b|controller\.restore|restoreReady/);
  // i18n keys stay available even though the button is not rendered.
  assert.equal(en.restore, "Restore purchases");
  assert.equal(zh.restore, "恢复购买");
  assert.equal(en.restoreHint, "Verified by the App Store with your Apple ID");
  assert.equal(zh.restoreHint, "通过 App Store 验证你的 Apple 账户");
  // Plans, subscribe button and purchase gate still render in the iOS branch.
  assert.match(
    freeBranch,
    /iosStore \? \([\s\S]*?className="plan-wrap"[\s\S]*?\{planCards\}[\s\S]*?className="membership-actions"[\s\S]*?disabled=\{!purchaseReady\}[\s\S]*?controller\.purchase\(plan\)[\s\S]*?t\.subscribeAnnualWithPrice[\s\S]*?t\.subscribeQuarterlyWithPrice[\s\S]*?<\/section>\s*\)\s*:\s*\(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\)/,
  );
  // #8a unbound-ended FREE shows the neutral ended notice, never a restore CTA.
  assert.match(
    page,
    /canPurchase &&\s*top === "FREE" &&\s*\(store\.unboundEnded \|\| store\.localExpiredOwn\)\s*\?\s*t\.unboundEndedNote/,
  );
  assert.equal(
    en.unboundEndedNote,
    "Your previous subscription has ended. You can subscribe again.",
  );
  assert.equal(zh.unboundEndedNote, "此前的订阅已结束，可重新订阅。");
  // Android/desktop (!canPurchase) branches are untouched: platformNote only.
  assert.match(
    freeBranch,
    /\)\s*:\s*\(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\)\s*\)\s*:\s*\(\s*<p className="membership-note">\{t\.desktopNote\}<\/p>\s*\)/,
  );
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
  // The footer note keys off autoRenew/managed, never the plan branch; the
  // auto-renew status lives in the merged account card instead of the footer.
  assert.doesNotMatch(footerExpr, /quarterly|currentPlan|tier/);
  assert.doesNotMatch(footerExpr, /autoRenew|renewUnknownNote/);
  assert.match(
    page,
    /showAutoRenewStatus && status\.autoRenew === true \? \(\s*<span className="membership-renew-note">\s*\{t\.autoRenewOnLine\}/,
  );
  assert.match(
    page,
    /showAutoRenewStatus && status\.autoRenew === false \? \(\s*remaining \? \(/,
  );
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
    /\{!neutralHero && \(top === "FREE" \|\| top === "PLUS"\) && noticeText \? \(\s*<p className="membership-note" role="status">\s*\{noticeText\}\s*<\/p>\s*\) : null\}/,
  );
});

test("membership page hides store notices during PROCESSING and keeps FREE expiry notice", () => {
  const guard = '{!neutralHero && (top === "FREE" || top === "PLUS") && noticeText ? (';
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
  const processingEnd = page.indexOf('{top === "FREE" && !neutralHero ?', processingStart);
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
    /restoreNone:\s*"No purchases to restore\. If this subscription belongs to another Keel account, it can’t be restored to the current account\. Manage it in the App Store or sign in with the original Keel account\."/,
  );
});

test("membership page shows the address-binding warning in FREE and PLUS in both locales", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  // !canPurchase (Android/desktop/web) keeps the existing generic store copy.
  assert.equal(
    en.addressBindingNote,
    "Subscription benefits are bound to this address. After deleting your server account or changing addresses, the original subscription can’t be restored or used; cancel it in the store before subscribing again.",
  );
  assert.equal(
    zh.addressBindingNote,
    "订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法恢复或使用；再订阅前请先在商店取消当前订阅。",
  );
  // canPurchase/iOS gets the App Store ownership wording.
  assert.match(en.addressBindingNotePurchasable, /Manage it in the App Store/);
  assert.match(en.addressBindingNotePurchasable, /another Keel account/);
  assert.match(zh.addressBindingNotePurchasable, /可在 App Store 管理订阅/);
  assert.match(zh.addressBindingNotePurchasable, /另一个 Keel 账号/);
  assert.doesNotMatch(en.addressBindingNotePurchasable, /cancel[^.]*subscribe again/i);
  // Full original text moves into the footer disclosure; the short binding
  // line stays visible in both states.
  assert.match(
    page,
    /<button\s*className="membership-disclosure-toggle"\s*type="button"\s*aria-expanded=\{detailsOpen\}\s*aria-controls="mp-binding-details"\s*onClick=\{\(\) => setDetailsOpen\(\(open\) => !open\)\}\s*>\s*\{t\.detailsToggle\}/,
  );
  assert.match(
    page,
    /<div\s*className="membership-disclosure-panel"\s*id="mp-binding-details"\s*hidden=\{!detailsOpen\}\s*>\s*\{canPurchase\s*\?\s*t\.addressBindingNotePurchasable\s*:\s*t\.addressBindingNote\}\s*<\/div>/,
  );
  assert.match(
    page,
    /\{top === "PLUS"\s*\?\s*t\.bindingNoteShortPlus\s*:\s*t\.bindingNoteShortFree\}/,
  );
  const detailsAt = page.indexOf('id="mp-binding-details"');
  const freeAt = page.indexOf('{top === "FREE" && !neutralHero ?');
  const plusSecondaryAt = page.indexOf('{top === "PLUS" && status ? (', freeAt);
  assert.ok(
    detailsAt > plusSecondaryAt,
    "the footer disclosure renders after the FREE/PLUS main content",
  );
  // The existing store-notice gate stays intact and single-sited.
  assert.match(page, /\{!neutralHero && \(top === "FREE" \|\| top === "PLUS"\) && noticeText \?/);
  assert.equal(page.split("{noticeText}").length - 1, 1);
});

test("manual membership conflicts retain the localized 409 copy and error render path", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(
    en.errorConflict,
    "This subscription is linked to another Keel account or can’t be linked to the current account. Manage it in the App Store, sign in with the original Keel account, or contact support.",
  );
  assert.equal(
    zh.errorConflict,
    "该订阅已绑定另一个 Keel 账号，或无法关联到当前账号。可在 App Store 管理订阅、使用原 Keel 账号登录，或联系支持。",
  );
  assert.equal(membershipErrorStrings("MEMBERSHIP_CONFLICT", "en"), en.errorConflict);
  assert.equal(
    membershipErrorStrings("MEMBERSHIP_CONFLICT", "zh-Hans"),
    zh.errorConflict,
  );
  // Legacy error banner stays for non-blocked errors; blocked pages hide it and
  // never render the old 409 banner.
  assert.match(
    page,
    /\{!neutralHero && errorText \? \(\s*<div className="membership-notice" role="alert">/,
  );
  assert.match(page, /store\.error[\s\S]*?membershipErrorStrings\(store\.error\.code, t\.locale\)/);
  assert.doesNotMatch(en.errorConflict, /cancel this subscription in the App Store first/i);
  assert.doesNotMatch(zh.errorConflict, /先.*取消.*再重新订阅/);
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
  assert.match(
    page,
    /showAutoRenewStatus && status\.autoRenew === false \?[\s\S]*?remaining[\s\S]*?membership-renew-note warn/,
  );
  assert.match(
    page,
    /\{managed && !crossChannelReadOnly \? \([\s\S]*?t\.manageSubscription/,
  );
  assert.match(page, /\{!managed \|\| crossChannelReadOnly \? null : operation \?/);
  assert.match(page, /\{manageOpen && managed && !crossChannelReadOnly \? \(/);
  assert.match(page, /const showAutoRenewStatus = managed \|\| crossChannelReadOnly;/);
  // Channel note replaces the old platform-only note in PLUS; the footer no
  // longer carries renewal copy (auto-renew lives in the merged card).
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
  assert.doesNotMatch(footerExpr, /crossChannelReadOnly|autoRenewNote|renewUnknownNote/);
  // FREE keeps the existing Android note and purchase/unavailable behavior.
  const freeStart = page.indexOf(
    '{top === "FREE" && !neutralHero ?',
    page.indexOf('className="membership-account-card"'),
  );
  const freeBranch = page.slice(
    freeStart,
    page.indexOf('{top === "PLUS" && status ? (', freeStart),
  );
  assert.match(freeBranch, /platformNote/);
  assert.match(freeBranch, /t\.purchaseUnavailable/);
  assert.match(page, /const platformNote =\s*platform === "android"\s*\? t\.androidNote/);
});

test("v3.4 page derives probe-aware state and neutral hero for blocked/unbound/failed", () => {
  assert.match(
    page,
    /const pageState: MembershipPageState = canPurchase\s*\?\s*controller\.pageState\(now\)\s*:\s*topRaw;/,
  );
  assert.match(page, /const blocked = canPurchase && pageState === "BLOCKED";/);
  assert.match(
    page,
    /const blockedUnbound = canPurchase && pageState === "BLOCKED_UNBOUND";/,
  );
  assert.match(
    page,
    /const probeFailedView = canPurchase && pageState === "PROBE_FAILED";/,
  );
  assert.match(
    page,
    /const neutralHero = blocked \|\| blockedUnbound \|\| probeFailedView;/,
  );
  assert.match(
    page,
    /const top: MembershipTopState =\s*canPurchase && topRaw === "FREE" && pageState === "CHECKING"\s*\?\s*"CHECKING"\s*:\s*canPurchase && topRaw === "FREE" && pageState === "PROCESSING"\s*\?\s*"PROCESSING"\s*:\s*topRaw;/,
  );
  assert.match(
    page,
    /const probeChecking =\s*canPurchase && topRaw === "FREE" && top === "CHECKING";/,
  );
  assert.match(
    page,
    /const checkingLabel = probeChecking \? t\.checkingEntitlement : t\.checkingStatus;/,
  );
  // Neutral card: FREE badge for blocked/unbound/failed, CHECKING/PROCESSING
  // badges otherwise; the card title is "Membership status".
  const neutralStart = page.indexOf("const neutralCard =");
  const neutralEnd = page.indexOf("const platformNote =", neutralStart);
  const neutral = page.slice(neutralStart, neutralEnd);
  assert.match(
    neutral,
    /const neutralCard = neutralHero \|\| \(top !== "FREE" && top !== "PLUS"\);/,
  );
  assert.match(neutral, /const neutralBadgeText = neutralHero\s*\?\s*t\.badgeFree/);
  assert.match(
    page,
    /\{neutralCard \? \(\s*<div className="membership-card">[\s\S]*?<h2 className="membership-title">\{t\.statusTitle\}<\/h2>/,
  );
  assert.doesNotMatch(page, /const showUpgradeHeading|badgeClass|badgeText =/);
  // The hero title and the conflict card title come from distinct sources.
  assert.match(
    page,
    /const conflictTitle = blocked\s*\?\s*conflictKind === "active_other"\s*\?\s*t\.conflictActiveTitle\s*:\s*conflictKind === "expired_other"\s*\?\s*t\.conflictExpiredTitle\s*:\s*conflictKind === "unknown"\s*\?\s*t\.conflictUnknownTitle\s*:\s*t\.conflictNeutralTitle\s*:\s*blockedUnbound\s*\?\s*store\.unboundState === "active"\s*\?\s*t\.unboundActiveTitle\s*:\s*t\.unboundUnknownTitle\s*:\s*"";/,
  );
  assert.match(
    page,
    /const conflictUnconfirmedPurchase = ownership\?\.detectedVia === "purchase";/,
  );
  assert.match(
    page,
    /const conflictBody = blocked\s*\?\s*conflictKind === "active_other"\s*\?\s*t\.conflictActiveBody\s*:\s*conflictKind === "expired_other"\s*\?\s*t\.conflictExpiredBody\s*:\s*conflictKind === "unknown"\s*\?\s*t\.conflictUnknownBody\s*:\s*conflictUnconfirmedPurchase\s*\?\s*t\.conflictPurchaseBodyUnconfirmed\s*:\s*t\.conflictUnconfirmedBody\s*:\s*blockedUnbound\s*\?\s*store\.unboundState === "active"\s*\?\s*t\.unboundActiveBody\s*:\s*t\.unboundUnknownBody\s*:\s*"";/,
  );
  // Before ownership-check confirms bound_other the card body never asserts
  // another Keel account: purchase uses the #22 neutral body, other sources
  // use the dedicated neutral body.
  assert.match(
    page,
    /conflictKind === null[\s\S]*?|conflictUnconfirmedPurchase/,
  );
  assert.doesNotMatch(
    page,
    /conflictKind === null\s*\?\s*t\.conflictUnknownBody/,
  );
  assert.match(
    page,
    /const conflictPrimaryRecheck = blocked && conflictKind === "expired_other";/,
  );
});

test("v3.4 blocked and unbound cards render neutral structure, actions, support and hide purchase surfaces", () => {
  const cardStart = page.indexOf("{blocked || blockedUnbound ? (");
  const cardEnd = page.indexOf("{probeFailedView ? (");
  assert.ok(cardStart > 0 && cardEnd > cardStart, "conflict card slice exists");
  const card = page.slice(cardStart, cardEnd);
  assert.match(card, /className="membership-conflict-card"/);
  assert.match(card, /role="status"/);
  assert.match(card, /aria-labelledby="membership-conflict-title"/);
  assert.match(card, /tabIndex=\{-1\}/);
  assert.match(
    card,
    /<h3\s*id="membership-conflict-title"\s*className="membership-conflict-title"\s*ref=\{conflictTitleRef\}\s*tabIndex=\{-1\}\s*>\s*\{conflictTitle\}\s*<\/h3>/,
  );
  assert.match(card, /<p className="membership-conflict-body">\{conflictBody\}<\/p>/);
  assert.match(card, /className="membership-note membership-conflict-recent">\s*\{t\.conflictRecentPurchaseNote\}/);
  assert.match(
    card,
    /\{offline \? \(\s*<p className="membership-note" role="status">\s*\{t\.offlineNote\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    card,
    /\{conflictRecheckFailed \? \(\s*<p className="membership-note" role="status">\s*\{t\.probeFailedBody\}\s*<\/p>\s*\) : null\}/,
  );
  // expired_other leads with Check again; other kinds lead with Manage.
  const branchStart = card.indexOf("{conflictPrimaryRecheck ? (");
  const branchSplit = card.indexOf(") : (", branchStart);
  assert.ok(branchStart > 0 && branchSplit > branchStart, "action branches exist");
  const recheckBranch = card.slice(branchStart, branchSplit);
  assert.match(recheckBranch, /className="primary"[\s\S]*?disabled=\{conflictActionsDisabled\}[\s\S]*?aria-busy=\{rechecking\}[\s\S]*?onClick=\{\(\) => void runRecheck\(\)\}[\s\S]*?\{rechecking \? t\.conflictRechecking : t\.conflictRecheck\}/);
  assert.match(recheckBranch, /className="secondary"[\s\S]*?disabled=\{rechecking\}[\s\S]*?onClick=\{\(\) => void controller\.openManagement\(\)\}[\s\S]*?\{t\.conflictManageStore\}/);
  const manageBranch = card.slice(
    branchSplit,
    card.indexOf("</div>", branchSplit),
  );
  assert.match(manageBranch, /className="primary"[\s\S]*?disabled=\{rechecking\}[\s\S]*?onClick=\{\(\) => void controller\.openManagement\(\)\}[\s\S]*?\{t\.conflictManageStore\}/);
  assert.match(manageBranch, /className="secondary"[\s\S]*?disabled=\{conflictActionsDisabled\}[\s\S]*?aria-busy=\{rechecking\}[\s\S]*?onClick=\{\(\) => void runRecheck\(\)\}[\s\S]*?\{rechecking \? t\.conflictRechecking : t\.conflictRecheck\}/);
  // Login hint + support guide are shown only for blocked (bound_other), never
  // for the non-conflict unbound cards.
  assert.match(
    card,
    /\{blocked \? \(\s*<>\s*<p className="membership-note">\{t\.conflictLoginHint\}<\/p>\s*<p className="membership-note">\{t\.conflictSupportGuide\}<\/p>\s*<\/>\s*\) : null\}/,
  );
  assert.equal(card.match(/conflictLoginHint/g)?.length, 1);
  assert.equal(card.match(/conflictSupportGuide/g)?.length, 1);
  // Management failures render inside the card without touching conflict state.
  assert.match(
    card,
    /\{store\.error\?\.scope === "management" \? \(\s*<p className="membership-note" role="status">\s*\{membershipErrorStrings\(store\.error\.code, t\.locale\)\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    card,
    /\{onOpenSupport \? \(\s*<button\s*className="membership-link membership-conflict-support"\s*type="button"\s*onClick=\{onOpenSupport\}\s*>\s*\{t\.conflictSupport\}\s*<\/button>\s*\) : null\}/,
  );
  // Blocked/unbound cards never render plans, prices, subscribe or restore.
  assert.doesNotMatch(
    card,
    /controller\.purchase|controller\.restore|planCards|plan-card|subscribeWithPrice|t\.subscribe\b|priceAnnual|priceQuarterly|membership-restore-link/,
  );
  // All other purchase surfaces are gated off for the neutral hero.
  assert.match(page, /\{!neutralHero && bannerText \? \(/);
  assert.match(page, /\{!neutralHero && errorText \? \(/);
  assert.match(page, /\{!neutralHero && \(top === "FREE" \|\| top === "PLUS"\) && noticeText \? \(/);
  assert.match(
    page,
    /\{canPurchase\s*\?\s*t\.addressBindingNotePurchasable\s*:\s*t\.addressBindingNote\}/,
  );
  assert.match(page, /\{neutralCard \? \(/);
  assert.match(page, /\{top === "FREE" && !neutralHero \? \(/);
  assert.match(
    page,
    /const footerNote =\s*!neutralHero && platform === "android" && top === "PROCESSING"/,
  );
  assert.match(page, /const showFooter = top === "FREE" \|\| top === "PLUS" \|\| top === "PROCESSING";/);
  assert.equal(page.match(/t\.freeStatus/g)?.length, 1);
  assert.equal(page.match(/t\.freeLede/g)?.length ?? 0, 0);
  assert.equal(page.match(/t\.autoRenewNoteTerm/g)?.length, 1);
  assert.equal(page.match(/t\.plusBenefit/g)?.length, 2);
  // PLUS is never hidden by probe states.
  assert.match(page, /\{top === "PLUS" && status \? \(/);
});

test("v3.4 probe failed and probe checking render retry/checking states without conflict or purchase copy", () => {
  const failedStart = page.indexOf("{probeFailedView ? (");
  const failedEnd = page.indexOf('{top === "PROCESSING" && processing ? (');
  assert.ok(failedStart > 0 && failedEnd > failedStart, "probe failed card slice exists");
  const failedCard = page.slice(failedStart, failedEnd);
  assert.match(failedCard, /className="membership-conflict-card"/);
  assert.match(failedCard, /role="status"/);
  assert.match(failedCard, /aria-labelledby="membership-probe-failed-title"/);
  assert.match(
    failedCard,
    /<h3\s*id="membership-probe-failed-title"\s*className="membership-conflict-title"\s*ref=\{conflictTitleRef\}\s*tabIndex=\{-1\}\s*>\s*\{t\.probeFailedTitle\}\s*<\/h3>/,
  );
  assert.match(failedCard, /<p className="membership-conflict-body">\{t\.probeFailedBody\}<\/p>/);
  assert.match(
    failedCard,
    /\{offline \? \(\s*<p className="membership-note" role="status">\s*\{t\.offlineNote\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    failedCard,
    /<button\s*className="primary"\s*type="button"\s*disabled=\{rechecking \|\| probeBackoffMs > 0\}\s*aria-busy=\{rechecking\}\s*onClick=\{\(\) => void runRecheck\(\)\}\s*>\s*\{rechecking \? t\.conflictRechecking : t\.probeFailedRetry\}\s*<\/button>/,
  );
  assert.match(
    failedCard,
    /<button\s*className="secondary"\s*type="button"\s*disabled=\{rechecking\}\s*onClick=\{\(\) => void controller\.openManagement\(\)\}\s*>\s*\{t\.conflictManageStore\}\s*<\/button>/,
  );
  assert.match(
    failedCard,
    /\{store\.error\?\.scope === "management" \? \(\s*<p className="membership-note" role="status">\s*\{membershipErrorStrings\(store\.error\.code, t\.locale\)\}\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    failedCard,
    /\{onOpenSupport \? \(\s*<button\s*className="membership-link membership-conflict-support"\s*type="button"\s*onClick=\{onOpenSupport\}\s*>\s*\{t\.conflictSupport\}\s*<\/button>\s*\) : null\}/,
  );
  assert.doesNotMatch(
    failedCard,
    /conflictNeutralTitle|conflictActiveTitle|conflictExpiredTitle|conflictUnknownTitle|unboundActiveTitle|unboundUnknownTitle|conflictPurchaseTitle|conflictPurchaseBody|conflictRecentPurchaseNote|conflictLoginHint|controller\.purchase|controller\.restore|planCards|plan-card|subscribeWithPrice|t\.subscribe\b|membership-restore-link/,
  );
  // Backoff derives from the failed probe's Retry-After window.
  assert.match(
    page,
    /const probeBackoffMs =\s*probe\.status === "failed" &&\s*probe\.failedAt !== undefined &&\s*probe\.retryAfterMs !== undefined\s*\?\s*Math\.max\(0, probe\.failedAt \+ probe\.retryAfterMs - now\)\s*:\s*0;/,
  );
  // Probe-checking uses the entitlement-specific checking copy in the neutral card.
  const neutralStart = page.indexOf("{neutralCard ? (");
  const freeStripStart = page.indexOf('{top === "FREE" && !neutralHero ? (', neutralStart);
  assert.ok(
    neutralStart > 0 && freeStripStart > neutralStart,
    "neutral status card renders before the FREE status strip",
  );
  assert.match(
    page.slice(neutralStart, freeStripStart),
    /\{checkingLabel\}\s*<\/p>\s*\)\s*\) : null\}\s*<\/div>\s*\) : null\}/,
  );
  const plusCardAt = page.indexOf('className="membership-account-card"', freeStripStart);
  const errorAt = page.indexOf("{!neutralHero && errorText ?");
  assert.ok(
    plusCardAt > freeStripStart && errorAt > plusCardAt,
    "status area renders before the error notice",
  );
  assert.equal(page.match(/\{checkingLabel\}/g)?.length, 2);
});

test("v3.4 recheck disables with aria-busy, restores focus and #22 uses a sticky top role=alert", () => {
  const recheckStart = page.indexOf("const runRecheck = useCallback");
  const recheckEnd = page.indexOf("// After the blocked-card recheck settles", recheckStart);
  assert.ok(recheckStart > 0 && recheckEnd > recheckStart, "runRecheck slice exists");
  const runRecheck = page.slice(recheckStart, recheckEnd);
  assert.match(runRecheck, /if \(rechecking\) \{\s*return;\s*\}/);
  assert.match(runRecheck, /setRechecking\(true\);/);
  assert.match(runRecheck, /await controller\.recheckEntitlement\(\);/);
  assert.doesNotMatch(
    runRecheck,
    /runEntitlementProbe\(\{ sync: false, reason: "recheck" \}\)/,
  );
  assert.match(
    runRecheck,
    /finally \{\s*if \(mountedRef\.current\) \{\s*setRechecking\(false\);\s*\}\s*\}/,
  );
  assert.match(
    page,
    /useEffect\(\(\) => \{\s*if \(wasRecheckingRef\.current && !rechecking && mountedRef\.current\) \{\s*conflictTitleRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*\}\s*wasRecheckingRef\.current = rechecking;\s*\}, \[rechecking\]\);/,
  );
  assert.match(page, /const conflictActionsDisabled = rechecking \|\| offline;/);
  // #22 strong prompt: role=alert at the very top, permanent, no retry button,
  // neutral copy until ownership-check confirms bound_other.
  const alertStart = page.indexOf("{conflictAlert ? (");
  const heroStart = page.indexOf('<div className="membership-card">');
  assert.ok(alertStart > 0 && heroStart > alertStart, "alert renders above hero card");
  const alert = page.slice(alertStart, heroStart);
  assert.match(alert, /className="membership-conflict-alert" role="alert"/);
  assert.match(alert, /\{t\.conflictPurchaseTitle\}/);
  assert.match(alert, /conflictAlertBody/);
  assert.doesNotMatch(alert, /button|onClick|onClose|dismiss|purchase|restore|subscribe/);
  assert.match(
    page,
    /const conflictAlert =\s*blocked &&\s*\(store\.purchaseConflict !== null \|\|\s*\(conflictConfirmed &&\s*\(conflictHintKind === "purchase" \|\| conflictHintKind === "switch"\)\)\);/,
  );
  const alertConfirmed = page.slice(
    page.indexOf("const conflictAlertConfirmed ="),
    page.indexOf("const conflictAlertBody ="),
  );
  assert.match(alertConfirmed, /conflictConfirmed &&/);
  assert.match(alertConfirmed, /store\.purchaseConflict\?\.confirmed === true/);
  assert.match(alertConfirmed, /conflictHintKind === "purchase"/);
  assert.match(alertConfirmed, /conflictHintKind === "switch"/);
  assert.match(alertConfirmed, /\);/);
  assert.match(
    page,
    /const conflictAlertBody = conflictAlertConfirmed\s*\?\s*t\.conflictPurchaseBody\s*:\s*t\.conflictPurchaseBodyUnconfirmed;/,
  );
});

test("v3.4 membership page tick never re-arms the probe; vault unlock triggers it instead", () => {
  const tickStart = page.indexOf("const timer = setInterval(() => {");
  const tickEnd = page.indexOf("}, 30_000);", tickStart);
  assert.ok(tickStart > 0 && tickEnd > tickStart, "tick slice exists");
  const tick = page.slice(tickStart, tickEnd);
  assert.match(tick, /store\.expireIfDue\(next\);/);
  assert.doesNotMatch(
    tick,
    /ensureProbeCurrent|sync: true|subscriptionAudit|ownershipCheck/,
  );
  assert.doesNotMatch(page, /ensureProbeCurrent/);
  assert.doesNotMatch(provider, /ensureProbeCurrent/);
  // A soft lock keeps the session view and a hard lock event may be lost, so
  // CoreProvider observes the vault unlock itself and opens a new scope.
  assert.match(
    provider,
    /observeVaultUnlocks\(client, \(\) => controller\.onVaultUnlocked\(\)\)/,
  );
  assert.match(provider, /<CoreContext\.Provider value=\{observedClient\}>/);
});

test("v3.4 paywall gates blocked/unbound/failed/checking and preserves non-purchasable fallback", () => {
  assert.match(paywall, /const canPurchase = controller\.canPurchase\(\);/);
  assert.match(
    paywall,
    /const pageState = canPurchase \? controller\.pageState\(now\) : top;/,
  );
  assert.match(paywall, /const blocked = canPurchase && pageState === "BLOCKED";/);
  assert.match(
    paywall,
    /const unbound = canPurchase && pageState === "BLOCKED_UNBOUND";/,
  );
  assert.match(
    paywall,
    /const probeFailed = canPurchase && pageState === "PROBE_FAILED";/,
  );
  assert.match(
    paywall,
    /const probeChecking =\s*canPurchase && pageState === "CHECKING" && top === "FREE";/,
  );
  assert.match(
    paywall,
    /const probeGate = blocked \|\| unbound \|\| probeFailed \|\| probeChecking;/,
  );
  const noticeStart = paywall.indexOf("{probeChecking ? (");
  const actionsStart = paywall.indexOf('<div className="dialog-actions">');
  assert.ok(noticeStart > 0 && actionsStart > noticeStart, "paywall notice slice exists");
  const notice = paywall.slice(noticeStart, actionsStart);
  assert.match(notice, /\{probeChecking \? \([\s\S]*?\{t\.checkingEntitlement\}[\s\S]*?\) : probeFailed \? \(/);
  assert.match(
    notice,
    /\) : probeFailed \? \([\s\S]*?<strong>\{t\.probeFailedTitle\}<\/strong>[\s\S]*?\{t\.probeFailedBody\}[\s\S]*?\) : blocked \|\| unbound \? \(/,
  );
  assert.match(
    notice,
    /\) : blocked \|\| unbound \? \([\s\S]*?<strong>\{conflictTitle\}<\/strong>[\s\S]*?\{t\.conflictRecentPurchaseNote\}[\s\S]*?\) : checking \? \(/,
  );
  assert.doesNotMatch(
    notice,
    /plan-card|planCards|subscribe|price|controller\.purchase|controller\.restore|paywallViewPlans/,
  );
  const actions = paywall.slice(actionsStart);
  assert.match(
    actions,
    /\{probeGate \? \(\s*<>\s*\{onOpenMembership \? \(\s*<button\s*className="primary"\s*type="button"\s*onClick=\{handleOpenMembership\}\s*>\s*\{t\.paywallViewStatus\}\s*<\/button>\s*\) : null\}\s*<button\s*className="secondary"[\s\S]*?\{t\.paywallNotNow\}[\s\S]*?\) : free \? \(/,
  );
  const probeGateActions = actions.slice(
    actions.indexOf("{probeGate ? ("),
    actions.indexOf(") : free ? ("),
  );
  assert.doesNotMatch(
    probeGateActions,
    /paywallViewPlans|t\.subscribe|price|controller\.purchase|controller\.restore|plan-card/,
  );
  // The legacy generic CHECKING and FREE branches still exist behind the gate.
  assert.match(actions, /\) : free \? \(/);
  assert.match(actions, /\) : checking \? \(/);
});

test("v3.4 settings/account/chat consumers gate on derived membership state and pass offline", () => {
  const canPurchaseAt = settings.indexOf(
    "const membershipCanPurchase = canPurchaseMembership(platform, core);",
  );
  const pageStateAt = settings.indexOf(
    "const membershipPage = membershipController.pageState(Date.now());",
  );
  assert.ok(
    canPurchaseAt > 0 && pageStateAt > canPurchaseAt,
    "canPurchase is derived before the page state",
  );
  assert.match(
    settings,
    /const membershipProcessing =\s*membershipTop === "PROCESSING" \|\| membershipPage === "PROCESSING";/,
  );
  assert.match(
    settings,
    /\(membershipCanPurchase && membershipPage === "CHECKING"\)/,
  );
  assert.match(
    settings,
    /membershipCanUpgrade=\{\s*membershipCanPurchase && membershipPage === "FREE"\s*\}/,
  );
  assert.match(
    settings,
    /membershipPurchaseAllowed=\{\s*membershipPage === "FREE" \|\| membershipPage === "PLUS"\s*\}/,
  );
  assert.match(
    settings,
    /readOnline\(typeof navigator === "undefined" \? null : navigator\)/,
  );
  assert.match(settings, /window\.addEventListener\("online", update\);/);
  assert.match(settings, /window\.addEventListener\("offline", update\);/);
  assert.match(settings, /window\.removeEventListener\("online", update\);/);
  assert.match(settings, /window\.removeEventListener\("offline", update\);/);
  assert.match(settings, /offline=\{!membershipOnline\}/);
  assert.match(
    settings,
    /onOpenSupport=\{\(\) =>\s*openLink\(SUPPORT_CONTACTS\.supportUrl, t\.settings\.rows\.support\)\s*\}/,
  );
  // AccountPage CTA requires both the upgrade capability and purchasable state.
  assert.match(accountPage, /membershipPurchaseAllowed = true,/);
  assert.match(
    accountPage,
    /\) : membershipPhase === "expired" &&\s*membershipCanUpgrade &&\s*membershipPurchaseAllowed \? \(/,
  );
  assert.equal(accountPage.match(/membershipPurchaseAllowed/g)?.length, 3);
  // ChatScreen keeps routing through MembershipPaywall only.
  assert.match(chat, /<MembershipPaywall/);
  assert.doesNotMatch(
    chat,
    /membershipPageState|BLOCKED_UNBOUND|PROBE_FAILED|conflictNeutralTitle|ownershipConflict|purchaseConflict|entitlementProbe/,
  );
});

test("v3.4 Android canPurchase=false keeps legacy copy and page branches", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(
    en.androidNote,
    "Membership is managed in Google Play. This device shows the current status only.",
  );
  assert.equal(zh.androidNote, "会员由 Google Play 管理；本设备仅显示当前状态。");
  assert.equal(
    en.membershipEnded,
    "Your membership has ended. You can subscribe again.",
  );
  assert.equal(zh.membershipEnded, "会员已到期，可重新订阅。");
  assert.equal(
    en.desktopNote,
    "Membership is managed in the iOS or Android app. This device shows the current status only.",
  );
  assert.match(
    page,
    /const platformNote =\s*platform === "android"\s*\? t\.androidNote\s*:\s*platform !== "ios"\s*\?\s*t\.desktopNote\s*:\s*"";/,
  );
  const freeStart = page.indexOf(
    '{top === "FREE" && !neutralHero ?',
    page.indexOf('className="membership-account-card"'),
  );
  const freeBranch = page.slice(
    freeStart,
    page.indexOf('{top === "PLUS" && status ? (', freeStart),
  );
  assert.match(
    freeBranch,
    /mobileStore \? \(\s*iosStore \? \(\s*<section/,
  );
  assert.match(
    freeBranch,
    /\) : \(\s*<p className="membership-note">\{platformNote\}<\/p>\s*\)\s*\) : \(\s*<p className="membership-note">\{t\.desktopNote\}<\/p>\s*\)/,
    "Android FREE branch renders only the Google Play platform note",
  );
  // Page state never enters blocked/probe states when !canPurchase.
  assert.match(
    page,
    /const pageState: MembershipPageState = canPurchase\s*\?\s*controller\.pageState\(now\)\s*:\s*topRaw;/,
  );
  assert.match(
    page,
    /const blocked = canPurchase && pageState === "BLOCKED";/,
  );
  // Legacy addressBindingNote and membershipEnded stay for !canPurchase.
  assert.match(
    page,
    /canPurchase\s*\?\s*t\.addressBindingNotePurchasable\s*:\s*t\.addressBindingNote/,
  );
  assert.match(
    page,
    /const statusSubText =[\s\S]*?store\.notice === "membershipEnded"[\s\S]*?t\.expiredOwnNote\(fullUntil\)/,
  );
  assert.match(
    page,
    /store\.notice === "membershipEnded"\s*\?\s*canPurchase\s*\?\s*fullUntil\s*\?\s*""\s*:\s*t\.unboundEndedNote\s*:\s*t\.membershipEnded/,
  );
  // #8a neutral ended note is gated to canPurchase FREE.
  assert.match(
    page,
    /canPurchase &&\s*top === "FREE" &&\s*\(store\.unboundEnded \|\| store\.localExpiredOwn\)\s*\?\s*t\.unboundEndedNote/,
  );
  // Paywall's probe gate is canPurchase-gated too (falls back to top state).
  assert.match(
    paywall,
    /const pageState = canPurchase \? controller\.pageState\(now\) : top;/,
  );
  // Page entry only refreshes/loads products; probe/audit/ownership belong to
  // the controller and are platform-gated there.
  assert.doesNotMatch(page, /subscriptionAudit|ownershipCheck|sync: true/);
});

test("v3.4 conflict copy, curly apostrophes and locale parity", () => {
  const en = MEMBERSHIP_STRINGS.en;
  const zh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.equal(en.conflictNeutralTitle, "Membership not active");
  assert.equal(zh.conflictNeutralTitle, "会员未生效");
  assert.equal(en.conflictActiveTitle, "Subscription active on another Keel account");
  assert.equal(zh.conflictActiveTitle, "订阅正在另一个 Keel 账号生效");
  assert.equal(
    en.conflictActiveBody,
    "This Apple ID’s subscription is active on another Keel account. You can’t use, restore, or buy it with the current Keel account. Cancelling the subscription won’t move it here. Manage it in the App Store, or sign in with the original Keel account.",
  );
  assert.equal(
    zh.conflictActiveBody,
    "当前 Apple 账户（Apple ID）的订阅正在另一个 Keel 账号上生效，当前 Keel 账号无法使用、恢复或购买它。取消订阅不会把会员转移过来。可前往 App Store 管理订阅，或使用原 Keel 账号登录。",
  );
  assert.equal(en.conflictExpiredTitle, "Subscription linked to another Keel account");
  assert.equal(zh.conflictExpiredTitle, "订阅绑定在另一个 Keel 账号");
  assert.equal(
    en.conflictExpiredBody,
    "This Apple ID’s previous subscription has expired and is still linked to another Keel account. Subscribing again would keep the same subscription record and won’t activate on the current Keel account. Don’t subscribe again here. Sign in with the original Keel account; if the original account was deleted, is being deleted, or you can’t access it, check again or contact support.",
  );
  assert.equal(
    zh.conflictExpiredBody,
    "当前 Apple 账户（Apple ID）的历史订阅已过期，并仍绑定在另一个 Keel 账号。再次订阅会沿用同一订阅记录，无法在当前 Keel 账号生效。请不要在此账号重复订阅。请使用原 Keel 账号登录；如原账号已删除、正在删除或无法登录，请重新检查或联系支持。",
  );
  assert.equal(en.conflictUnknownTitle, "Subscription linked to another Keel account");
  assert.equal(zh.conflictUnknownTitle, "订阅绑定在另一个 Keel 账号");
  assert.equal(
    en.conflictUnknownBody,
    "This Apple ID’s subscription record is linked to another Keel account or can’t be linked to the current Keel account, so the current Keel account can’t buy or restore it. Sign in with the original Keel account, or contact support.",
  );
  assert.equal(
    zh.conflictUnknownBody,
    "当前 Apple 账户（Apple ID）的订阅记录已绑定另一个 Keel 账号，或无法关联到当前 Keel 账号，当前 Keel 账号无法购买或恢复此订阅。请使用原 Keel 账号登录，或联系支持。",
  );
  assert.equal(
    en.conflictUnconfirmedBody,
    "We can’t confirm which Keel account this subscription belongs to right now. Don’t subscribe again here. Check again, or contact support.",
  );
  assert.equal(
    zh.conflictUnconfirmedBody,
    "暂时无法确认此订阅在当前 Keel 账号的归属，请不要重复订阅。请重新检查，或联系支持。",
  );
  // The neutral unconfirmed card body never asserts another Keel account.
  for (const neutral of [en.conflictUnconfirmedBody, zh.conflictUnconfirmedBody]) {
    assert.doesNotMatch(neutral, /another Keel account|另一个 Keel 账号/);
  }
  assert.equal(en.unboundActiveTitle, "Subscription still active in the App Store");
  assert.equal(zh.unboundActiveTitle, "订阅仍在 App Store 生效");
  assert.equal(
    en.unboundActiveBody,
    "This Apple ID still has a Keel subscription that’s active in the App Store, but it can’t be used or restored with the current Keel account. Manage or cancel it in the App Store. You can subscribe again after it ends.",
  );
  assert.equal(
    zh.unboundActiveBody,
    "此 Apple 账户（Apple ID）仍有一项 Keel 订阅在 App Store 生效，但无法在当前 Keel 账号使用或恢复。请在 App Store 中管理或取消该订阅；订阅结束后可重新订阅。",
  );
  assert.equal(en.unboundUnknownTitle, "Subscription record in the App Store");
  assert.equal(zh.unboundUnknownTitle, "App Store 中的订阅记录");
  assert.equal(
    en.unboundUnknownBody,
    "This Apple ID still has a Keel subscription record in the App Store, but it can’t be used or restored with the current Keel account. Manage or cancel it in the App Store before subscribing again.",
  );
  assert.equal(
    zh.unboundUnknownBody,
    "此 Apple 账户（Apple ID）在 App Store 仍有 Keel 订阅记录，但无法在当前 Keel 账号使用或恢复。请在 App Store 中管理或取消该订阅后再重新订阅。",
  );
  assert.equal(en.unboundEndedNote, "Your previous subscription has ended. You can subscribe again.");
  assert.equal(zh.unboundEndedNote, "此前的订阅已结束，可重新订阅。");
  assert.equal(
    en.conflictRecentPurchaseNote,
    "If you recently completed a purchase in the App Store and membership isn’t active, manage the subscription in the App Store or contact support.",
  );
  assert.equal(
    zh.conflictRecentPurchaseNote,
    "如果你最近在 App Store 完成了购买但会员未生效，请在 App Store 管理订阅或联系支持。",
  );
  assert.equal(
    en.conflictPurchaseTitle,
    "The App Store completed this transaction — membership not active",
  );
  assert.equal(zh.conflictPurchaseTitle, "App Store 已完成此次交易，但会员未生效");
  assert.equal(
    en.conflictPurchaseBodyUnconfirmed,
    "The App Store completed this transaction, but this subscription belongs to another Keel account or can’t be linked to the current Keel account, and it isn’t active on the current Keel account. Don’t purchase again. Manage the subscription in the App Store, or contact support if you need help.",
  );
  assert.equal(
    zh.conflictPurchaseBodyUnconfirmed,
    "App Store 已完成此次交易，但该订阅属于另一个 Keel 账号，或无法关联到当前 Keel 账号，未在当前账号生效。请勿重复购买。可前往 App Store 管理订阅；如需协助，请联系支持。",
  );
  assert.equal(
    en.conflictPurchaseBody,
    "The App Store completed this transaction, but this subscription belongs to another Keel account and isn’t active on the current Keel account. Don’t purchase again. Manage the subscription in the App Store, or contact support if you need help.",
  );
  assert.equal(
    zh.conflictPurchaseBody,
    "App Store 已完成此次交易，但该订阅属于另一个 Keel 账号，未在当前 Keel 账号生效。请勿重复购买。可前往 App Store 管理订阅；如需协助，请联系支持。",
  );
  assert.equal(en.conflictManageStore, "Manage subscription in the App Store");
  assert.equal(zh.conflictManageStore, "在 App Store 中管理订阅");
  assert.equal(en.conflictRecheck, "Check again");
  assert.equal(zh.conflictRecheck, "重新检查");
  assert.equal(en.conflictRechecking, "Checking…");
  assert.equal(zh.conflictRechecking, "正在检查…");
  assert.equal(en.conflictSupport, "Contact support");
  assert.equal(zh.conflictSupport, "联系支持");
  assert.equal(
    en.conflictSupportGuide,
    "If the original Keel account was deleted or you can’t access it, contact support: Settings → Help & legal → Support.",
  );
  assert.equal(
    zh.conflictSupportGuide,
    "若原 Keel 账号已删除或无法登录，请联系支持：设置 → 帮助与法律 → 支持。",
  );
  assert.equal(
    en.conflictLoginHint,
    "To use this subscription, sign out of the current Keel account and sign in with the original one in Settings.",
  );
  assert.equal(
    zh.conflictLoginHint,
    "如需使用此订阅，请在设置中退出当前 Keel 账号，并使用原 Keel 账号登录。",
  );
  assert.equal(en.checkingEntitlement, "Checking your subscription…");
  assert.equal(zh.checkingEntitlement, "正在检查订阅状态…");
  assert.equal(en.probeFailedTitle, "Couldn’t check your subscription status");
  assert.equal(zh.probeFailedTitle, "暂时无法确认订阅状态");
  assert.equal(
    en.probeFailedBody,
    "We couldn’t check your subscription status right now. You can’t subscribe or restore purchases until your subscription status is confirmed. Try again, or manage your subscription in the App Store.",
  );
  assert.equal(
    zh.probeFailedBody,
    "暂时无法确认订阅状态，确认前无法订阅或恢复购买。请重试；也可以在 App Store 中管理订阅。",
  );
  assert.equal(en.probeFailedRetry, "Try again");
  assert.equal(zh.probeFailedRetry, "重试");
  assert.equal(
    en.expiredOwnNote("Jan 1, 2026"),
    "Plus ended on Jan 1, 2026. You can subscribe again.",
  );
  assert.equal(
    zh.expiredOwnNote("2026年1月1日"),
    "Plus 已于 2026年1月1日 到期，可重新订阅。",
  );
  assert.equal(
    en.addressBindingNotePurchasable,
    "Subscription benefits are bound to the current address. After deleting your server account or changing addresses, the original subscription can’t be restored or used here. Manage it in the App Store; if it still belongs to another Keel account, subscribing again won’t move it here. If the original Keel account was deleted, check the subscription status again before subscribing.",
  );
  assert.equal(
    zh.addressBindingNotePurchasable,
    "订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法在当前地址恢复或使用。可在 App Store 管理订阅；若订阅仍属于另一个 Keel 账号，重新订阅不会迁移到这里。如原 Keel 账号已删除，请重新检查订阅状态后再订阅。",
  );
  // English copy uses typographic apostrophes only.
  const enNewCopy = [
    en.conflictActiveBody,
    en.conflictExpiredBody,
    en.conflictUnknownBody,
    en.conflictUnconfirmedBody,
    en.unboundActiveBody,
    en.unboundUnknownBody,
    en.conflictRecentPurchaseNote,
    en.conflictPurchaseBodyUnconfirmed,
    en.conflictPurchaseBody,
    en.conflictSupportGuide,
    en.conflictLoginHint,
    en.checkingEntitlement,
    en.probeFailedTitle,
    en.probeFailedBody,
    en.addressBindingNotePurchasable,
    en.expiredOwnNote("Jan 1, 2026"),
  ];
  for (const copy of enNewCopy) {
    assert.ok(!copy.includes("'"), `straight apostrophe in: ${copy}`);
  }
  assert.ok(en.probeFailedTitle.includes("’"));
  assert.ok(en.conflictPurchaseBody.includes("isn’t"));
  assert.ok(en.conflictPurchaseBody.includes("Don’t"));
  // Hero title and card titles are always distinct.
  for (const strings of [en, zh]) {
    for (const title of [
      strings.conflictNeutralTitle,
      strings.conflictActiveTitle,
      strings.conflictExpiredTitle,
      strings.conflictUnknownTitle,
      strings.unboundActiveTitle,
      strings.unboundUnknownTitle,
      strings.probeFailedTitle,
    ]) {
      assert.notEqual(title, strings.statusTitle);
    }
  }
});

test("v3.4 conflict CSS covers 44pt targets, wrapping and semantic tokens", () => {
  assert.doesNotMatch(css, /(?:#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\()/);
  assert.doesNotMatch(css, /var\(--navy/);
  for (const cls of [
    ".membership-conflict-alert",
    ".membership-conflict-alert-title",
    ".membership-conflict-alert-body",
    ".membership-conflict-card",
    ".membership-conflict-title",
    ".membership-conflict-title:focus-visible",
    ".membership-conflict-body",
    ".membership-conflict-recent",
    ".membership-conflict-actions > button",
    ".membership-conflict-support",
    ".membership-conflict-support:focus-visible",
    ".membership-conflict-actions > button:focus-visible",
  ]) {
    assert.ok(css.includes(cls), `missing CSS rule ${cls}`);
  }
  const added = css.slice(css.indexOf(".membership-conflict-alert"));
  assert.match(added, /\.membership-conflict-alert \{[^}]*border: 1px solid var\(--warn-ink\);/);
  assert.match(added, /\.membership-conflict-card \{[^}]*outline: none;/);
  assert.match(
    added,
    /\.membership-conflict-title \{[^}]*overflow-wrap: anywhere;/,
  );
  assert.match(
    added,
    /\.membership-conflict-body \{[^}]*overflow-wrap: anywhere;/,
  );
  assert.match(
    added,
    /\.membership-conflict-recent \{[^}]*overflow-wrap: anywhere;/,
  );
  assert.match(
    added,
    /\.membership-conflict-actions > button \{[^}]*min-height: 48px;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/,
  );
  assert.match(
    added,
    /\.membership-conflict-support \{[^}]*align-self: flex-start;[^}]*min-height: 44px;/,
  );
  assert.match(added, /outline: 2px solid var\(--accent-ink\);/);
  assert.doesNotMatch(added, /white-space:\s*nowrap/);
  assert.doesNotMatch(added, /(?:min-width|width):\s*\d{3,}px/);
});
