import { resolveLocale, type Locale } from "./i18n.ts";

/**
 * Membership copy lives here instead of the shared `i18n.ts`: the paywall and
 * settings page are the only consumers, and keeping the strings local avoids
 * touching the main catalog while other batches are editing it. If the main
 * catalog later absorbs these strings, this module can re-export them.
 */
export interface MembershipStrings {
  pageTitle: string;
  sectionStatus: string;
  statusActive: (date: string) => string;
  statusExpired: string;
  statusUnknown: string;
  refresh: string;
  refreshing: string;
  restore: string;
  manage: string;
  purchase: string;
  purchasePending: string;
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
    sectionStatus: "Current membership",
    statusActive: (date) => `Active until ${date}`,
    statusExpired: "No active membership",
    statusUnknown: "Membership status unavailable",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    restore: "Restore purchases",
    manage: "Manage subscription",
    purchase: "Subscribe",
    purchasePending: "A purchase is pending approval.",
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
    sectionStatus: "当前会员",
    statusActive: (date) => `有效期至 ${date}`,
    statusExpired: "暂无有效会员",
    statusUnknown: "暂时无法获取会员状态",
    refresh: "刷新",
    refreshing: "正在刷新…",
    restore: "恢复购买",
    manage: "管理订阅",
    purchase: "订阅",
    purchasePending: "购买等待批准。",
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
