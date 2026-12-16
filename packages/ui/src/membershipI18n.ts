import { resolveLocale, type Locale } from "./i18n.ts";

/**
 * Membership copy lives here instead of the shared `i18n.ts`: the paywall and
 * settings page are the only consumers, and keeping the strings local avoids
 * touching the main catalog while other batches are editing it.
 *
 * Memberships are one-time purchases (3 months / 12 months), never
 * auto-renewing: there is no Manage copy, and buying again before expiry adds
 * time. Prices always arrive from the store (`displayPrice`), never composed.
 */
export interface MembershipStrings {
  pageTitle: string;
  plusTitle: string;
  lede: string;
  badgeFree: string;
  badgePlus: string;
  planGroup: string;
  planQuarterlyLabel: string;
  planQuarterlySub: string;
  planAnnualLabel: string;
  planAnnualSub: string;
  bestValue: string;
  priceQuarterly: (price: string) => string;
  priceAnnual: (price: string) => string;
  /** Root-row value while the address has no active membership. */
  fromPrice: string;
  memberUntil: (date: string) => string;
  endsInDays: (days: number) => string;
  endingSoon: (days: number) => string;
  buy: (label: string) => string;
  buyWithPrice: (label: string, price: string) => string;
  add: (label: string) => string;
  addWithPrice: (label: string, price: string) => string;
  purchasing: string;
  restore: string;
  restoring: string;
  restored: string;
  restoreNone: string;
  restoreUnavailable: string;
  oneTimeNote: string;
  offlineNote: string;
  retryPurchase: string;
  dismiss: string;
  termsLink: string;
  privacyLink: string;
  statusActive: (date: string) => string;
  nonIosNote: string;
  paywallTitle: string;
  paywallBody: string;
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
    planGroup: "Membership length",
    planQuarterlyLabel: "3 months",
    planQuarterlySub: "90 days, one-time",
    planAnnualLabel: "12 months",
    planAnnualSub: "365 days, one-time",
    bestValue: "Best value",
    priceQuarterly: (price) => `${price} / 3 months`,
    priceAnnual: (price) => `${price} / year`,
    fromPrice: "From $90",
    memberUntil: (date) => `Member until ${date}`,
    endsInDays: (days) => `Ends in ${days} ${days === 1 ? "day" : "days"}`,
    endingSoon: (days) =>
      `Your membership ends in ${days} ${days === 1 ? "day" : "days"}. Add time before it ends to keep sending.`,
    buy: (label) => `Buy ${label}`,
    buyWithPrice: (label, price) => `Buy ${label} — ${price}`,
    add: (label) => `Add ${label}`,
    addWithPrice: (label, price) => `Add ${label} — ${price}`,
    purchasing: "Purchasing…",
    restore: "Restore purchases",
    restoring: "Restoring…",
    restored: "Membership restored.",
    restoreNone: "No purchases to restore.",
    restoreUnavailable: "Restore purchases is unavailable on this device.",
    oneTimeNote:
      "One-time purchase, no auto-renewal. Buying again before it ends adds time.",
    offlineNote: "Offline — purchases and Restore need a connection.",
    retryPurchase: "Retry purchase",
    dismiss: "Dismiss",
    termsLink: "Terms of Service",
    privacyLink: "Privacy Policy",
    statusActive: (date) => `Active until ${date}`,
    nonIosNote:
      "Memberships are purchased in the iOS app. This device shows the current status only.",
    paywallTitle: "Membership required",
    paywallBody:
      "Sending photos or voice messages requires membership. It is a one-time purchase; it does not auto-renew.",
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
    planGroup: "会员时长",
    planQuarterlyLabel: "3 个月",
    planQuarterlySub: "90 天，一次性",
    planAnnualLabel: "12 个月",
    planAnnualSub: "365 天，一次性",
    bestValue: "最超值",
    priceQuarterly: (price) => `${price} / 3 个月`,
    priceAnnual: (price) => `${price} / 年`,
    fromPrice: "$90 起",
    memberUntil: (date) => `会员有效期至 ${date}`,
    endsInDays: (days) => `还剩 ${days} 天`,
    endingSoon: (days) => `会员将在 ${days} 天后到期，到期前加购可继续发送。`,
    buy: (label) => `购买 ${label}`,
    buyWithPrice: (label, price) => `购买 ${label} — ${price}`,
    add: (label) => `加购 ${label}`,
    addWithPrice: (label, price) => `加购 ${label} — ${price}`,
    purchasing: "正在购买…",
    restore: "恢复购买",
    restoring: "正在恢复…",
    restored: "会员已恢复。",
    restoreNone: "没有可恢复的购买。",
    restoreUnavailable: "此设备暂时无法恢复购买。",
    oneTimeNote: "一次性购买，不会自动续订；到期前再次购买会顺延时长。",
    offlineNote: "离线：购买与恢复需要联网。",
    retryPurchase: "重试购买",
    dismiss: "关闭",
    termsLink: "服务条款",
    privacyLink: "隐私政策",
    statusActive: (date) => `有效期至 ${date}`,
    nonIosNote: "会员需在 iOS App 内购买；本设备仅显示当前状态。",
    paywallTitle: "需要会员",
    paywallBody: "发送图片或语音消息需要会员。会员为一次性购买，不会自动续订。",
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

/** Shared date form used by the settings page and the paywall: ISO YYYY-MM-DD. */
export function formatMembershipDate(untilMs: number): string {
  const date = new Date(untilMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
