import type { PlatformKind } from "@keel/contracts";

import { resolveLocale, type Locale } from "./i18n.ts";

/**
 * Membership copy lives here instead of the shared `i18n.ts`: the paywall and
 * settings page are the only consumers, and keeping the strings local avoids
 * touching the main catalog while other batches are editing it. If the main
 * catalog later absorbs these strings, this module can re-export them.
 */
export interface MembershipStrings {
  pageTitle: string;
  plusTitle: string;
  lede: string;
  badgeFree: string;
  badgePlus: string;
  priceLine: (price: string) => string;
  renews: (date: string) => string;
  upgrade: (price: string) => string;
  upgradePlain: string;
  purchasing: string;
  manage: string;
  manageAppStore: string;
  manageGooglePlay: string;
  manageWeb: string;
  restore: string;
  restoring: string;
  restored: string;
  restoreNone: string;
  restoreUnavailable: string;
  footerIos: string;
  footerAndroid: string;
  footerWeb: string;
  offlineNote: string;
  retryPurchase: string;
  dismiss: string;
  termsLink: string;
  privacyLink: string;
  statusActive: (date: string) => string;
  purchase: string;
  nonIosNote: string;
  paywallTitle: string;
  paywallBody: string;
  paywallPrice: (price: string) => string;
  paywallRestore: string;
  paywallNotNow: string;
  voiceDraftPlay: string;
  voiceDraftDelete: string;
  voiceDraftNeedsMembership: string;
  errorConflict: string;
  errorUnavailable: string;
  errorGeneric: string;
}

export const MEMBERSHIP_STRINGS: Record<Locale, MembershipStrings> = {
  en: {
    pageTitle: "Membership",
    plusTitle: "Plus membership",
    lede: "Send photos and voice messages. Receiving is always free. Membership follows this address.",
    badgeFree: "FREE",
    badgePlus: "PLUS",
    priceLine: (price) => `${price} / year`,
    renews: (date) => `Renews ${date}`,
    upgrade: (price) => `Upgrade — ${price} / year`,
    upgradePlain: "Upgrade",
    purchasing: "Purchasing…",
    manage: "Manage subscription",
    manageAppStore: "Manage in App Store",
    manageGooglePlay: "Manage in Google Play",
    manageWeb: "Manage on web",
    restore: "Restore purchases",
    restoring: "Restoring…",
    restored: "Membership restored.",
    restoreNone: "No purchases to restore.",
    restoreUnavailable: "Restore purchases is unavailable on this device.",
    footerIos: "Manage renewals in your App Store account.",
    footerAndroid: "Manage renewals in Google Play.",
    footerWeb: "Manage renewals on the web.",
    offlineNote:
      "Offline — Upgrade and Restore need a connection. Manage still opens your subscription settings.",
    retryPurchase: "Retry purchase",
    dismiss: "Dismiss",
    termsLink: "Terms of Service",
    privacyLink: "Privacy Policy",
    statusActive: (date) => `Active until ${date}`,
    purchase: "Subscribe",
    nonIosNote:
      "Memberships are purchased in the iOS app. This device shows the current status only.",
    paywallTitle: "Membership required",
    paywallBody:
      "Sending photos or voice messages requires an active membership.",
    paywallPrice: (price) => `${price} per year`,
    paywallRestore: "Restore purchases",
    paywallNotNow: "Not now",
    voiceDraftPlay: "Play voice message",
    voiceDraftDelete: "Delete draft",
    voiceDraftNeedsMembership:
      "Voice message saved. Membership is required to send it.",
    errorConflict:
      "This subscription is linked to another account. Sign in with that account or restore purchases.",
    errorUnavailable: "The App Store is unavailable right now. Try again later.",
    errorGeneric: "Membership could not be updated. Try again.",
  },
  "zh-Hans": {
    pageTitle: "会员",
    plusTitle: "Plus 会员",
    lede: "可发送图片与语音消息。接收永远免费。会员跟随此地址。",
    badgeFree: "FREE",
    badgePlus: "PLUS",
    priceLine: (price) => `${price} / 年`,
    renews: (date) => `续订于 ${date}`,
    upgrade: (price) => `升级 — ${price} / 年`,
    upgradePlain: "升级",
    purchasing: "正在购买…",
    manage: "管理订阅",
    manageAppStore: "在 App Store 中管理",
    manageGooglePlay: "在 Google Play 中管理",
    manageWeb: "在网页中管理",
    restore: "恢复购买",
    restoring: "正在恢复…",
    restored: "会员已恢复。",
    restoreNone: "没有可恢复的购买。",
    restoreUnavailable: "此设备暂时无法恢复购买。",
    footerIos: "在 App Store 账户中管理续费。",
    footerAndroid: "在 Google Play 中管理续费。",
    footerWeb: "在网页上管理续费。",
    offlineNote: "离线：升级与恢复需要联网；管理订阅仍可打开系统订阅页。",
    retryPurchase: "重试购买",
    dismiss: "关闭",
    termsLink: "服务条款",
    privacyLink: "隐私政策",
    statusActive: (date) => `有效期至 ${date}`,
    purchase: "订阅",
    nonIosNote: "会员需在 iOS App 内购买；本设备仅显示当前状态。",
    paywallTitle: "需要会员",
    paywallBody: "发送图片或语音消息需要有效会员。",
    paywallPrice: (price) => `${price} / 年`,
    paywallRestore: "恢复购买",
    paywallNotNow: "暂不",
    voiceDraftPlay: "播放语音",
    voiceDraftDelete: "删除草稿",
    voiceDraftNeedsMembership: "语音已保留，发送需要会员。",
    errorConflict: "该订阅已绑定其他账号，请用原账号登录或恢复购买。",
    errorUnavailable: "App Store 暂时不可用，请稍后重试。",
    errorGeneric: "会员状态更新失败，请重试。",
  },
};

/** Resolves the membership strings for an OS locale (en fallback). */
export function membershipStrings(locale?: string | null): MembershipStrings {
  return MEMBERSHIP_STRINGS[resolveLocale(locale)];
}

/**
 * The platform's subscription-management page, used only when the host wires
 * no `onManage` handler. Web/desktop have no system page, so they return null
 * and the Manage action is hidden instead.
 */
export function membershipManageUrl(platform: PlatformKind): string | null {
  switch (platform) {
    case "ios":
      return "https://apps.apple.com/account/subscriptions";
    case "android":
      return "https://play.google.com/store/account/subscriptions";
    default:
      return null;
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
    default:
      return t.errorGeneric;
  }
}

/** Shared date form used by the settings page and the paywall. */
export function formatMembershipDate(locale: Locale, untilMs: number): string {
  const tag = locale === "zh-Hans" ? "zh-CN" : "en";
  return new Intl.DateTimeFormat(tag, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(untilMs));
}
