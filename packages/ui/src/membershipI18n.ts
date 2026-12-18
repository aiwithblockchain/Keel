import type { PlatformKind } from "@keel/contracts";

import { resolveLocale, type Locale } from "./i18n.ts";

/**
 * Membership copy for the membership page and paywall. Plans are modeled as
 * auto-renewing subscriptions (3 months / 12 months); prices always arrive
 * from the store (`displayPrice`), never composed or hardcoded here.
 */
export interface MembershipStrings {
  pageTitle: string;
  plusTitle: string;
  lede: string;
  badgeFree: string;
  badgePlus: string;
  badgeChecking: string;
  /** Shown while the entitlement has never been read (phase unknown). */
  checkingStatus: string;
  /** Shown when the first read fails and no cached status exists. */
  checkingFailed: string;
  checkingRetry: string;
  checkingRetrying: string;
  /** Settings root membership row while the phase is unknown. */
  checkingValue: string;
  planGroup: string;
  planQuarterlyLabel: string;
  planQuarterlySub: string;
  planAnnualLabel: string;
  planAnnualSub: string;
  bestValue: string;
  priceQuarterly: (price: string) => string;
  priceAnnual: (price: string) => string;
  memberUntil: (date: string) => string;
  endsInDays: (days: number) => string;
  endingSoon: (days: number) => string;
  subscribe: string;
  subscribeWithPrice: (price: string) => string;
  switchTo: (label: string) => string;
  switchWithPrice: (label: string, price: string) => string;
  purchasing: string;
  restore: string;
  restoring: string;
  restored: string;
  restoreNone: string;
  restoreUnavailable: string;
  autoRenewNote: string;
  offlineNote: string;
  retryPurchase: string;
  dismiss: string;
  termsLink: string;
  privacyLink: string;
  statusActive: (date: string) => string;
  androidNote: string;
  desktopNote: string;
  manageSubscription: string;
  manageTitle: string;
  manageProduct: string;
  manageNote: string;
  manageClose: string;
  manageInStore: string;
  purchaseUnavailable: string;
  purchasePendingNotice: string;
  purchaseStagedNotice: string;
  restoreStagedNotice: string;
  upgrade: string;
  paywallTitle: string;
  paywallBody: string;
  paywallRestore: string;
  paywallNotNow: string;
  voiceDraftPlay: string;
  voiceDraftDelete: string;
  voiceDraftNeedsMembership: string;
  errorConflict: string;
  errorUnavailable: string;
  errorNetwork: string;
  errorGeneric: string;
}

export const MEMBERSHIP_STRINGS: Record<Locale, MembershipStrings> = {
  en: {
    pageTitle: "Membership",
    plusTitle: "Plus membership",
    lede: "Send photos and voice messages. Receiving is always free. Membership follows this address.",
    badgeFree: "FREE",
    badgePlus: "PLUS",
    badgeChecking: "CHECKING",
    checkingStatus:
      "Checking membership status… Purchases and Restore are unavailable until this finishes.",
    checkingFailed:
      "Couldn’t check membership status. Check your connection and try again.",
    checkingRetry: "Try again",
    checkingRetrying: "Checking…",
    checkingValue: "Checking…",
    planGroup: "Membership plan",
    planQuarterlyLabel: "3 months",
    planQuarterlySub: "Auto-renews every 3 months",
    planAnnualLabel: "12 months",
    planAnnualSub: "Auto-renews every 12 months",
    bestValue: "Best value",
    priceQuarterly: (price) => `${price} / 3 months`,
    priceAnnual: (price) => `${price} / year`,
    memberUntil: (date) => `Member until ${date}`,
    endsInDays: (days) => `Ends in ${days} ${days === 1 ? "day" : "days"}`,
    endingSoon: (days) =>
      `Your membership ends in ${days} ${days === 1 ? "day" : "days"}. Manage your plan below.`,
    subscribe: "Subscribe",
    subscribeWithPrice: (price) => `Subscribe — ${price}`,
    switchTo: (label) => `Switch to ${label}`,
    switchWithPrice: (label, price) => `Switch to ${label} — ${price}`,
    purchasing: "Purchasing…",
    restore: "Restore purchases",
    restoring: "Restoring…",
    restored: "Membership restored.",
    restoreNone: "No purchases to restore.",
    restoreUnavailable: "Restore purchases is unavailable on this device.",
    autoRenewNote:
      "Auto-renews each period unless cancelled in your App Store or Google Play settings. Cancelling keeps access until the end of the current paid period.",
    offlineNote: "Offline — purchases and Restore need a connection.",
    retryPurchase: "Retry purchase",
    dismiss: "Dismiss",
    termsLink: "Terms of Service",
    privacyLink: "Privacy Policy",
    statusActive: (date) => `Active until ${date}`,
    androidNote:
      "Membership is managed in Google Play. This device shows the current status only.",
    desktopNote:
      "Membership is managed in the iOS or Android app. This device shows the current status only.",
    manageSubscription: "Manage subscription",
    manageTitle: "Manage subscription",
    manageProduct: "Keel Plus",
    manageNote:
      "Keel Plus renews automatically unless cancelled. Plan changes and cancellation are handled by App Store or Google Play; access continues until the end of the current paid period.",
    manageClose: "Close",
    manageInStore: "Manage in App Store",
    purchaseUnavailable: "Purchases aren’t available in this build yet.",
    purchasePendingNotice:
      "Purchase is pending approval. Membership updates after the App Store approves it.",
    purchaseStagedNotice:
      "Purchase complete. We couldn’t confirm membership yet; it will retry automatically.",
    restoreStagedNotice:
      "Restore started. Confirmation will retry automatically.",
    upgrade: "Upgrade to Plus",
    paywallTitle: "Membership required",
    paywallBody:
      "Sending photos or voice messages requires membership. Membership is an auto-renewing subscription; manage or cancel it in your App Store or Google Play settings. Cancelling keeps access until the end of the current paid period.",
    paywallRestore: "Restore purchases",
    paywallNotNow: "Not now",
    voiceDraftPlay: "Play voice message",
    voiceDraftDelete: "Delete draft",
    voiceDraftNeedsMembership:
      "Voice message saved. Membership is required to send it.",
    errorConflict:
      "This subscription is linked to another account. Sign in with that account or restore purchases.",
    errorUnavailable: "The App Store is unavailable right now. Try again later.",
    errorNetwork:
      "Couldn’t reach the server. Check your connection and try again.",
    errorGeneric: "Membership could not be updated. Try again.",
  },
  "zh-Hans": {
    pageTitle: "会员",
    plusTitle: "Plus 会员",
    lede: "可发送图片与语音消息。接收永远免费。会员跟随此地址。",
    badgeFree: "FREE",
    badgePlus: "PLUS",
    badgeChecking: "CHECKING",
    checkingStatus: "正在检查会员状态… 完成前无法购买或恢复购买。",
    checkingFailed: "无法检查会员状态，请检查网络后重试。",
    checkingRetry: "重试",
    checkingRetrying: "正在检查…",
    checkingValue: "正在检查…",
    planGroup: "会员方案",
    planQuarterlyLabel: "3 个月",
    planQuarterlySub: "每 3 个月自动续订",
    planAnnualLabel: "12 个月",
    planAnnualSub: "每 12 个月自动续订",
    bestValue: "最超值",
    priceQuarterly: (price) => `${price} / 3 个月`,
    priceAnnual: (price) => `${price} / 年`,
    memberUntil: (date) => `会员有效期至 ${date}`,
    endsInDays: (days) => `还剩 ${days} 天`,
    endingSoon: (days) => `会员将在 ${days} 天后到期，请在下方管理方案。`,
    subscribe: "订阅",
    subscribeWithPrice: (price) => `订阅 — ${price}`,
    switchTo: (label) => `切换到 ${label}`,
    switchWithPrice: (label, price) => `切换到 ${label} — ${price}`,
    purchasing: "正在购买…",
    restore: "恢复购买",
    restoring: "正在恢复…",
    restored: "会员已恢复。",
    restoreNone: "没有可恢复的购买。",
    restoreUnavailable: "此设备暂时无法恢复购买。",
    autoRenewNote:
      "除非在 App Store 或 Google Play 设置中取消，否则每个周期自动续订；取消后当前已付费周期内仍可继续使用。",
    offlineNote: "离线：购买与恢复需要联网。",
    retryPurchase: "重试购买",
    dismiss: "关闭",
    termsLink: "服务条款",
    privacyLink: "隐私政策",
    statusActive: (date) => `有效期至 ${date}`,
    androidNote: "会员由 Google Play 管理；本设备仅显示当前状态。",
    desktopNote: "会员需在 iOS 或 Android App 中管理；本设备仅显示当前状态。",
    manageSubscription: "管理订阅",
    manageTitle: "管理订阅",
    manageProduct: "Keel Plus",
    manageNote:
      "除非取消，否则 Keel Plus 会自动续订。更改方案与取消由 App Store 或 Google Play 处理；当前已付费周期内仍可继续使用。",
    manageClose: "关闭",
    manageInStore: "在 App Store 中管理",
    purchaseUnavailable: "此版本暂不支持购买。",
    purchasePendingNotice:
      "购买正在等待批准，App Store 批准后会员会自动更新。",
    purchaseStagedNotice:
      "购买已完成，暂时无法确认会员状态，将自动重试。",
    restoreStagedNotice: "已开始恢复购买，确认将自动重试。",
    upgrade: "升级到 Plus",
    paywallTitle: "需要会员",
    paywallBody:
      "发送图片或语音消息需要会员。会员为自动续订订阅，可在 App Store 或 Google Play 订阅设置中管理或取消；取消后当前已付费周期内仍可继续使用。",
    paywallRestore: "恢复购买",
    paywallNotNow: "暂不",
    voiceDraftPlay: "播放语音",
    voiceDraftDelete: "删除草稿",
    voiceDraftNeedsMembership: "语音已保留，发送需要会员。",
    errorConflict: "该订阅已绑定其他账号，请用原账号登录或恢复购买。",
    errorUnavailable: "App Store 暂时不可用，请稍后重试。",
    errorNetwork: "无法连接服务器，请检查网络后重试。",
    errorGeneric: "会员状态更新失败，请重试。",
  },
};

/** Resolves the membership strings for an OS locale (en fallback). */
export function membershipStrings(locale?: string | null): MembershipStrings {
  return MEMBERSHIP_STRINGS[resolveLocale(locale)];
}

/** Which store/status note applies to the host platform. */
export function membershipPlatformNote(
  platform: PlatformKind,
  t: MembershipStrings,
): string | null {
  switch (platform) {
    case "ios":
      return null;
    case "android":
      return t.androidNote;
    default:
      return t.desktopNote;
  }
}

/**
 * Localized failure text for a membership command error. Only the two codes
 * the kernel maps distinctly get their own copy; anything else (unknown code,
 * missing code, network failure) falls back to the generic retry text.
 */
export function membershipErrorStrings(
  code: string | null | undefined,
  locale?: string | null,
): string {
  const t = membershipStrings(locale);
  switch (code) {
    case "MEMBERSHIP_CONFLICT":
      return t.errorConflict;
    case "APPSTORE_UNAVAILABLE":
      return t.errorUnavailable;
    case "NETWORK":
      return t.errorNetwork;
    default:
      return t.errorGeneric;
  }
}

/** Shared date form used by the settings page and the paywall: ISO YYYY-MM-DD. */
export function formatMembershipDate(untilMs: number): string {
  const date = new Date(untilMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
