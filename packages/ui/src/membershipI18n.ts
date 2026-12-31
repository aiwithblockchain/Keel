import type { PlatformKind } from "@keel/contracts";

import { resolveLocale, type Locale } from "./i18n.ts";

/**
 * Membership copy for the membership page, paywall and settings root.
 * Prices always arrive from StoreKit `displayPrice`; nothing here composes a
 * price or hardcodes an amount. Dates use the shared local-time helper below.
 */
export interface MembershipStrings {
  locale: Locale;
  pageTitle: string;
  freeStatus: string;
  freeTitle: string;
  freeLede: string;
  statusTitle: string;
  plusTitle: string;
  lede: string;
  badgeFree: string;
  badgePlus: string;
  badgeProcessing: string;
  badgeChecking: string;
  checkingStatus: string;
  checkingFailed: string;
  checkingRetry: string;
  checkingRetrying: string;
  checkingValue: string;
  processingValue: string;
  planGroup: string;
  planQuarterlyLabel: string;
  planQuarterlySub: string;
  planQuarterlyTerm: string;
  planAnnualLabel: string;
  planAnnualSub: string;
  planAnnualTerm: string;
  bestValue: string;
  priceQuarterly: (price: string) => string;
  priceAnnual: (price: string) => string;
  memberUntil: (date: string) => string;
  relativeDays: (days: number) => string;
  relativeOneDay: string;
  relativeOneDayHours: (hours: number) => string;
  relativeHours: (hours: number) => string;
  relativeHoursMinutes: (hours: number, minutes: number) => string;
  relativeMinutes: (minutes: number) => string;
  endsInDays: (days: number) => string;
  endingSoon: (days: number) => string;
  autoRenewing: string;
  autoRenewOff: string;
  activeStatus: string;
  renewUnknownNote: string;
  subscribe: string;
  subscribeWithPrice: (price: string) => string;
  switchTo: (label: string) => string;
  switchWithPrice: (label: string, price: string) => string;
  changePlan: string;
  toAnnual: string;
  toQuarterly: string;
  switchToAnnual: string;
  switchToQuarterly: string;
  switchToAnnualWithPrice: (price: string) => string;
  switchToQuarterlyWithPrice: (price: string) => string;
  switchRules: string;
  planChangeRequested: string;
  pendingLabel: string;
  pendingPlanChangeHint: string;
  pendingPlanChangeText: (
    oldPlan: string,
    datetime: string,
    newPlan: string,
  ) => string;
  purchasing: string;
  restore: string;
  restoreHint: string;
  restoreAuthNote: string;
  restoring: string;
  restored: string;
  restoreActive: string;
  restoreNone: string;
  restoreUnavailable: string;
  restoreStagedNotice: string;
  restoreStagedSub: string;
  confirmingTitle: string;
  confirmingSub: string;
  confirmingLeave: string;
  confirmingStep1: string;
  confirmingStep2: string;
  confirmingStep3: string;
  awaitingTitle: string;
  awaitingSub: string;
  awaitingDismiss: string;
  awaitingDismissHint: string;
  awaitingNotApproved: string;
  awaitingNotApprovedSwitch: string;
  switchingConfirmAnnual: string;
  switchingConfirmQuarterly: string;
  switchingConfirmSub: string;
  welcomeBanner: string;
  currentSubscription: string;
  currentPlanAnnual: string;
  currentPlanQuarterly: string;
  currentPlanUnknown: string;
  currentPlanUnknownNote: string;
  autoRenewNote: string;
  offlineNote: string;
  retryPurchase: string;
  dismiss: string;
  termsLink: string;
  privacyLink: string;
  statusActive: (date: string) => string;
  addressBindingNote: string;
  appStoreChannelNote: string;
  googlePlayChannelNote: string;
  managedChannelNote: string;
  androidNote: string;
  desktopNote: string;
  manageSubscription: string;
  manageTitle: string;
  manageProduct: string;
  manageNote: string;
  manageNoteAutoRenewOff: string;
  manageClose: string;
  close: string;
  manageInStore: string;
  purchaseUnavailable: string;
  purchasePendingNotice: string;
  purchaseStagedNotice: string;
  upgrade: string;
  upgradeHeading: string;
  paywallTitle: string;
  paywallBody: string;
  paywallViewPlans: string;
  paywallViewStatus: string;
  paywallRedirectNote: string;
  paywallNotNow: string;
  voiceDraftPlay: string;
  voiceDraftDelete: string;
  voiceDraftNeedsMembership: string;
  purchaseFailed: string;
  membershipEnded: string;
  errorConflict: string;
  errorValidation: string;
  errorUnavailable: string;
  errorNetwork: string;
  errorGeneric: string;
  /** Ownership-preflight / conflict copy (v3.4 §2.7; canPurchase paths). */
  conflictNeutralTitle: string;
  conflictActiveTitle: string;
  conflictActiveBody: string;
  conflictExpiredTitle: string;
  conflictExpiredBody: string;
  conflictUnknownTitle: string;
  conflictUnknownBody: string;
  /** Neutral blocked-card body until ownership-check confirms bound_other. */
  conflictUnconfirmedBody: string;
  unboundActiveTitle: string;
  unboundActiveBody: string;
  unboundUnknownTitle: string;
  unboundUnknownBody: string;
  unboundEndedNote: string;
  conflictRecentPurchaseNote: string;
  conflictPurchaseTitle: string;
  conflictPurchaseBodyUnconfirmed: string;
  conflictPurchaseBody: string;
  conflictManageStore: string;
  conflictRecheck: string;
  conflictRechecking: string;
  conflictSupport: string;
  conflictSupportGuide: string;
  conflictLoginHint: string;
  checkingEntitlement: string;
  probeFailedTitle: string;
  probeFailedBody: string;
  probeFailedRetry: string;
  /** Neutral own-expiry hint for canPurchase/iOS (`#5`); Android keeps membershipEnded. */
  expiredOwnNote: (date: string) => string;
  /** Rewritten binding note for canPurchase/iOS; Android keeps addressBindingNote. */
  addressBindingNotePurchasable: string;
}

export const MEMBERSHIP_STRINGS: Record<Locale, MembershipStrings> = {
  en: {
    locale: "en",
    pageTitle: "Membership",
    freeStatus: "Not subscribed to Plus",
    freeTitle: "Free plan",
    freeLede:
      "Receiving messages is always free. Subscribe to Plus to send photos and voice messages.",
    statusTitle: "Membership status",
    plusTitle: "Plus membership",
    lede: "Send photos and voice messages. Receiving is always free. Membership follows this address.",
    badgeFree: "FREE",
    badgePlus: "PLUS",
    badgeProcessing: "PROCESSING",
    badgeChecking: "CHECKING",
    checkingStatus: "Checking membership status…",
    checkingFailed:
      "Couldn’t check membership status. Check your connection and try again.",
    checkingRetry: "Try again",
    checkingRetrying: "Checking…",
    checkingValue: "Checking…",
    processingValue: "Processing…",
    planGroup: "Membership plan",
    planQuarterlyLabel: "Quarterly",
    planQuarterlySub: "3 months · Auto-renews every 3 months",
    planQuarterlyTerm: "3 months",
    planAnnualLabel: "Annual",
    planAnnualSub: "12 months · Auto-renews yearly",
    planAnnualTerm: "12 months",
    bestValue: "Recommended",
    priceQuarterly: (price) => `${price} / 3 months`,
    priceAnnual: (price) => `${price} / year`,
    memberUntil: (date) => `Member until ${date}`,
    relativeDays: (days) => `${days} days left`,
    relativeOneDay: "1 day left",
    relativeOneDayHours: (hours) => `1 day ${hours} hr left`,
    relativeHours: (hours) => `${hours} hr left`,
    relativeHoursMinutes: (hours, minutes) =>
      `${hours} hr ${minutes} min left`,
    relativeMinutes: (minutes) => `${minutes} min left`,
    endsInDays: (days) => `${days} ${days === 1 ? "day" : "days"} left`,
    endingSoon: (days) =>
      `Your membership ends in ${days} ${days === 1 ? "day" : "days"}. Manage your plan below.`,
    autoRenewing: "Auto-renewing",
    autoRenewOff: "Auto-renew off",
    activeStatus: "Membership active",
    renewUnknownNote:
      "Renewal and cancellation are managed by the App Store.",
    subscribe: "Subscribe",
    subscribeWithPrice: (price) => `Subscribe — ${price}`,
    switchTo: (label) => `Switch to ${label}`,
    switchWithPrice: (label, price) => `Switch to ${label} — ${price}`,
    changePlan: "Change plan",
    toAnnual: "To Annual",
    toQuarterly: "To Quarterly",
    switchToAnnual: "Switch to annual",
    switchToQuarterly: "Switch to quarterly",
    switchToAnnualWithPrice: (price) => `Switch to annual — ${price}`,
    switchToQuarterlyWithPrice: (price) => `Switch to quarterly — ${price}`,
    switchRules:
      "Per Apple subscription group rules: upgrades take effect immediately with proration; downgrades apply at the end of the current period. Immediate vs. end-of-period timing follows the ASC subscription group levels and App Store confirmation.",
    planChangeRequested: "Plan change requested",
    pendingLabel: "Pending",
    pendingPlanChangeHint:
      "No further action needed — applies automatically when the current term ends.",
    pendingPlanChangeText: (oldPlan, datetime, newPlan) =>
      `After the current ${oldPlan} term ends (${datetime}), your plan switches to ${newPlan}. ${oldPlan} access stays active until then; manage or cancel in the App Store.`,
    purchasing: "Purchasing…",
    restore: "Restore purchases",
    restoreHint: "Verified by the App Store with your Apple ID",
    restoreAuthNote:
      "Restore purchases uses your Apple ID. The App Store may ask you to sign in or authenticate (password, Face ID, or Touch ID). Keel never sees your password.",
    restoring: "Restoring…",
    restored: "Membership restored.",
    restoreActive: "Membership active.",
    restoreNone:
      "No purchases to restore. If this subscription belongs to another Keel account, it can’t be restored to the current account. Manage it in the App Store or sign in with the original Keel account.",
    restoreUnavailable: "Restore purchases is unavailable on this device.",
    restoreStagedNotice:
      "Restore started. Confirmation will retry automatically.",
    restoreStagedSub:
      "Once confirmed, the active membership page opens automatically — no need to restore or purchase again.",
    confirmingTitle: "Membership activated. Syncing your access…",
    confirmingSub: "Confirming automatically. No need to purchase again.",
    confirmingLeave:
      "You can leave this page; syncing continues in the background.",
    confirmingStep1: "App Store confirmed payment",
    confirmingStep2: "Syncing membership access",
    confirmingStep3: "Opens the active membership page automatically",
    awaitingTitle: "Purchase pending approval",
    awaitingSub:
      "Membership updates automatically after the App Store approves it — no need to purchase again.",
    awaitingDismiss: "Dismiss",
    awaitingDismissHint:
      "Dismissing does not cancel the request; if it is approved later, membership still activates automatically. Don’t purchase again while waiting.",
    awaitingNotApproved:
      "The pending request wasn’t approved. You weren’t charged; you can subscribe again.",
    awaitingNotApprovedSwitch:
      "The pending request wasn’t approved. You weren’t charged.",
    switchingConfirmAnnual: "Switching to Annual. Syncing your access…",
    switchingConfirmQuarterly: "Switching to Quarterly. Syncing your access…",
    switchingConfirmSub:
      "The App Store confirmed the plan change. Your membership updates automatically — no need to act again.",
    welcomeBanner: "Welcome to Keel Plus",
    currentSubscription: "Current subscription",
    currentPlanAnnual: "Annual · 12 months",
    currentPlanQuarterly: "Quarterly · 3 months",
    currentPlanUnknown: "Keel Plus",
    currentPlanUnknownNote: "Manage your current plan in the App Store.",
    autoRenewNote:
      "Auto-renews each period unless cancelled in your App Store settings. Cancelling keeps access until the end of the current paid period.",
    offlineNote: "Offline — purchases and Restore need a connection.",
    retryPurchase: "Retry purchase",
    dismiss: "Dismiss",
    termsLink: "Terms of Service",
    privacyLink: "Privacy Policy",
    statusActive: (date) => `Active until ${date}`,
    addressBindingNote:
      "Subscription benefits are bound to this address. After deleting your server account or changing addresses, the original subscription can’t be restored or used; cancel it in the store before subscribing again.",
    appStoreChannelNote:
      "This membership was purchased through the App Store. To manage or cancel it, use the App Store on an iOS device.",
    googlePlayChannelNote:
      "This membership was purchased through Google Play. To manage or cancel it, use Google Play on an Android device.",
    managedChannelNote:
      "This membership is managed by the purchase channel. This device shows the current status only.",
    androidNote:
      "Membership is managed in Google Play. This device shows the current status only.",
    desktopNote:
      "Membership is managed in the iOS or Android app. This device shows the current status only.",
    manageSubscription: "Manage subscription",
    manageTitle: "Manage subscription",
    manageProduct: "Keel Plus",
    manageNote:
      "Keel Plus renews automatically unless cancelled. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period.",
    manageNoteAutoRenewOff:
      "Auto-renew is off. Re-enable it in the App Store. Plan changes and cancellation are handled by the App Store; access continues until the end of the current paid period.",
    manageClose: "Close",
    close: "Close",
    manageInStore: "Manage in App Store",
    purchaseUnavailable: "Purchases aren’t available in this build yet.",
    purchasePendingNotice: "Purchase pending approval",
    purchaseStagedNotice: "Membership activated. Syncing your access…",
    upgrade: "Upgrade to Plus",
    upgradeHeading: "Upgrade to Plus",
    paywallTitle: "Plus membership required",
    paywallBody:
      "Receiving messages and sending text are always free. Sending photos or voice messages requires Plus membership.",
    paywallViewPlans: "View membership plans",
    paywallViewStatus: "View membership status",
    paywallRedirectNote:
      "Choose a plan or restore purchases on the membership page.",
    paywallNotNow: "Not now",
    voiceDraftPlay: "Play voice message",
    voiceDraftDelete: "Delete draft",
    voiceDraftNeedsMembership:
      "Voice message saved. Membership is required to send it.",
    purchaseFailed: "Purchase didn’t complete. Please try again.",
    membershipEnded:
      "Your membership has ended. You can subscribe again.",
    errorConflict:
      "This subscription is linked to another Keel account or can’t be linked to the current account. Manage it in the App Store, sign in with the original Keel account, or contact support.",
    errorValidation:
      "Purchase validation failed. Subscribe again or restore purchases.",
    errorUnavailable: "The App Store is unavailable right now. Try again later.",
    errorNetwork:
      "Couldn’t reach the server. Check your connection and try again.",
    errorGeneric: "Membership could not be updated. Try again.",
    conflictNeutralTitle: "Membership not active",
    conflictActiveTitle: "Subscription active on another Keel account",
    conflictActiveBody:
      "This Apple ID’s subscription is active on another Keel account. You can’t use, restore, or buy it with the current Keel account. Cancelling the subscription won’t move it here. Manage it in the App Store, or sign in with the original Keel account.",
    conflictExpiredTitle: "Subscription linked to another Keel account",
    conflictExpiredBody:
      "This Apple ID’s previous subscription has expired and is still linked to another Keel account. Subscribing again would keep the same subscription record and won’t activate on the current Keel account. Don’t subscribe again here. Sign in with the original Keel account; if the original account was deleted, is being deleted, or you can’t access it, check again or contact support.",
    conflictUnknownTitle: "Subscription linked to another Keel account",
    conflictUnknownBody:
      "This Apple ID’s subscription record is linked to another Keel account or can’t be linked to the current Keel account, so the current Keel account can’t buy or restore it. Sign in with the original Keel account, or contact support.",
    conflictUnconfirmedBody:
      "We can’t confirm which Keel account this subscription belongs to right now. Don’t subscribe again here. Check again, or contact support.",
    unboundActiveTitle: "Subscription still active in the App Store",
    unboundActiveBody:
      "This Apple ID still has a Keel subscription that’s active in the App Store, but it can’t be used or restored with the current Keel account. Manage or cancel it in the App Store. You can subscribe again after it ends.",
    unboundUnknownTitle: "Subscription record in the App Store",
    unboundUnknownBody:
      "This Apple ID still has a Keel subscription record in the App Store, but it can’t be used or restored with the current Keel account. Manage or cancel it in the App Store before subscribing again.",
    unboundEndedNote:
      "Your previous subscription has ended. You can subscribe again.",
    conflictRecentPurchaseNote:
      "If you recently completed a purchase in the App Store and membership isn’t active, manage the subscription in the App Store or contact support.",
    conflictPurchaseTitle:
      "The App Store completed this transaction — membership not active",
    conflictPurchaseBodyUnconfirmed:
      "The App Store completed this transaction, but this subscription belongs to another Keel account or can’t be linked to the current Keel account, and it isn’t active on the current Keel account. Don’t purchase again. Manage the subscription in the App Store, or contact support if you need help.",
    conflictPurchaseBody:
      "The App Store completed this transaction, but this subscription belongs to another Keel account and isn’t active on the current Keel account. Don’t purchase again. Manage the subscription in the App Store, or contact support if you need help.",
    conflictManageStore: "Manage subscription in the App Store",
    conflictRecheck: "Check again",
    conflictRechecking: "Checking…",
    conflictSupport: "Contact support",
    conflictSupportGuide:
      "If the original Keel account was deleted or you can’t access it, contact support: Settings → Help & legal → Support.",
    conflictLoginHint:
      "To use this subscription, sign out of the current Keel account and sign in with the original one in Settings.",
    checkingEntitlement: "Checking your subscription…",
    probeFailedTitle: "Couldn’t check your subscription status",
    probeFailedBody:
      "We couldn’t check your subscription status right now. You can’t subscribe or restore purchases until your subscription status is confirmed. Try again, or manage your subscription in the App Store.",
    probeFailedRetry: "Try again",
    expiredOwnNote: (date) =>
      `Your membership ended on ${date}. You can subscribe again.`,
    addressBindingNotePurchasable:
      "Subscription benefits are bound to the current address. After deleting your server account or changing addresses, the original subscription can’t be restored or used here. Manage it in the App Store; if it still belongs to another Keel account, subscribing again won’t move it here. If the original Keel account was deleted, check the subscription status again before subscribing.",
  },
  "zh-Hans": {
    locale: "zh-Hans",
    pageTitle: "会员",
    freeStatus: "尚未订阅 Plus",
    freeTitle: "免费版",
    freeLede: "接收消息永远免费。订阅 Plus 后可发送图片和语音消息。",
    statusTitle: "会员状态",
    plusTitle: "Plus 会员",
    lede: "可发送图片与语音消息。接收永远免费。会员跟随此地址。",
    badgeFree: "FREE",
    badgePlus: "PLUS",
    badgeProcessing: "PROCESSING",
    badgeChecking: "CHECKING",
    checkingStatus: "正在检查会员状态…",
    checkingFailed: "无法检查会员状态，请检查网络后重试。",
    checkingRetry: "重试",
    checkingRetrying: "正在检查…",
    checkingValue: "正在检查…",
    processingValue: "处理中…",
    planGroup: "会员方案",
    planQuarterlyLabel: "季度订阅",
    planQuarterlySub: "3 个月 · 每 3 个月自动续订",
    planQuarterlyTerm: "3 个月",
    planAnnualLabel: "年度订阅",
    planAnnualSub: "12 个月 · 每 12 个月自动续订",
    planAnnualTerm: "12 个月",
    bestValue: "推荐",
    priceQuarterly: (price) => `${price} / 3 个月`,
    priceAnnual: (price) => `${price} / 年`,
    memberUntil: (date) => `会员有效期至 ${date}`,
    relativeDays: (days) => `还剩 ${days} 天`,
    relativeOneDay: "还剩 1 天",
    relativeOneDayHours: (hours) => `还剩 1 天 ${hours} 小时`,
    relativeHours: (hours) => `还剩 ${hours} 小时`,
    relativeHoursMinutes: (hours, minutes) =>
      `还剩 ${hours} 小时 ${minutes} 分钟`,
    relativeMinutes: (minutes) => `还剩 ${minutes} 分钟`,
    endsInDays: (days) => `还剩 ${days} 天`,
    endingSoon: (days) => `会员将在 ${days} 天后到期，请在下方管理方案。`,
    autoRenewing: "自动续订中",
    autoRenewOff: "已取消自动续订",
    activeStatus: "会员已生效",
    renewUnknownNote: "续订与取消由 App Store 管理。",
    subscribe: "订阅",
    subscribeWithPrice: (price) => `订阅 — ${price}`,
    switchTo: (label) => `切换到 ${label}`,
    switchWithPrice: (label, price) => `切换到 ${label} — ${price}`,
    changePlan: "变更方案",
    toAnnual: "切换到年度",
    toQuarterly: "切换到季度",
    switchToAnnual: "切换到年度订阅",
    switchToQuarterly: "切换到季度订阅",
    switchToAnnualWithPrice: (price) => `切换到年度订阅 — ${price}`,
    switchToQuarterlyWithPrice: (price) => `切换到季度订阅 — ${price}`,
    switchRules:
      "按 Apple 订阅组规则：升级即时生效并按比例结算；降级在当前周期结束后生效；立即或到期后生效以 ASC 订阅组等级与 App Store 确认页为准。",
    planChangeRequested: "已请求变更方案",
    pendingLabel: "待生效",
    pendingPlanChangeHint: "无需再次操作，到期后自动生效。",
    pendingPlanChangeText: (oldPlan, datetime, newPlan) => {
      const access = oldPlan.endsWith("订阅")
        ? oldPlan.slice(0, -"订阅".length)
        : oldPlan;
      return `当前${oldPlan}到期后（${datetime}）将切换为${newPlan}。期间保持${access}权益；如需更改或取消，请在 App Store 中管理。`;
    },
    purchasing: "正在购买…",
    restore: "恢复购买",
    restoreHint: "通过 App Store 验证你的 Apple 账户",
    restoreAuthNote:
      "恢复购买使用你的 Apple 账户。App Store 可能会要求登录或验证（密码、面容 ID 或触控 ID）；Keel 不会看到你的密码。",
    restoring: "正在恢复…",
    restored: "会员已恢复。",
    restoreActive: "会员已生效。",
    restoreNone:
      "没有可恢复的购买。若此订阅属于另一个 Keel 账号，无法在当前账号恢复；请在 App Store 管理订阅或使用原 Keel 账号登录。",
    restoreUnavailable: "此设备暂时无法恢复购买。",
    restoreStagedNotice: "已开始恢复购买，确认将自动重试。",
    restoreStagedSub:
      "恢复确认后将自动显示会员页，无需再次点击恢复或重新购买。",
    confirmingTitle: "会员开通成功，正在同步权益…",
    confirmingSub: "正在确认，将自动更新，无需重复购买。",
    confirmingLeave: "可以离开此页，同步会在后台继续。",
    confirmingStep1: "App Store 已确认付款",
    confirmingStep2: "正在同步会员权益",
    confirmingStep3: "完成后自动显示会员页",
    awaitingTitle: "购买正在等待批准",
    awaitingSub: "App Store 批准后会员会自动更新，无需再次购买。",
    awaitingDismiss: "关闭提示",
    awaitingDismissHint:
      "关闭不会取消批准请求；如之后批准，会员仍会自动开通。等待期间请勿重复购买。",
    awaitingNotApproved: "待批准请求未完成，未扣款，可重新订阅。",
    awaitingNotApprovedSwitch: "待批准请求未完成，未扣款。",
    switchingConfirmAnnual: "正在切换到年度订阅，正在同步权益…",
    switchingConfirmQuarterly: "正在切换到季度订阅，正在同步权益…",
    switchingConfirmSub:
      "App Store 已确认方案变更，会员权益将自动更新，无需重复操作。",
    welcomeBanner: "欢迎成为 Keel 会员",
    currentSubscription: "当前订阅",
    currentPlanAnnual: "年度订阅 · 12 个月",
    currentPlanQuarterly: "季度订阅 · 3 个月",
    currentPlanUnknown: "Keel Plus",
    currentPlanUnknownNote: "当前方案请在 App Store 中管理。",
    autoRenewNote:
      "除非在 App Store 设置中取消，否则每个周期自动续订；取消后当前已付费周期内仍可继续使用。",
    offlineNote: "离线：购买与恢复需要联网。",
    retryPurchase: "重试购买",
    dismiss: "关闭",
    termsLink: "服务条款",
    privacyLink: "隐私政策",
    statusActive: (date) => `有效期至 ${date}`,
    addressBindingNote:
      "订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法恢复或使用；再订阅前请先在商店取消当前订阅。",
    appStoreChannelNote:
      "此会员通过 App Store 订阅，管理或取消请在 iOS 设备的 App Store 中操作。",
    googlePlayChannelNote:
      "此会员通过 Google Play 订阅，管理或取消请在 Android 设备的 Google Play 中操作。",
    managedChannelNote: "此会员由购买渠道管理，本设备仅显示当前状态。",
    androidNote: "会员由 Google Play 管理；本设备仅显示当前状态。",
    desktopNote: "会员需在 iOS 或 Android App 中管理；本设备仅显示当前状态。",
    manageSubscription: "管理订阅",
    manageTitle: "管理订阅",
    manageProduct: "Keel Plus",
    manageNote:
      "除非取消，否则 Keel Plus 会自动续订。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。",
    manageNoteAutoRenewOff:
      "自动续订已关闭；如需重新开启，请在 App Store 中管理。更改方案与取消由 App Store 处理；当前已付费周期内仍可继续使用。",
    manageClose: "关闭",
    close: "关闭",
    manageInStore: "在 App Store 中管理",
    purchaseUnavailable: "此版本暂不支持购买。",
    purchasePendingNotice: "购买正在等待批准",
    purchaseStagedNotice: "会员开通成功，正在同步权益…",
    upgrade: "升级到 Plus",
    upgradeHeading: "升级到 Plus",
    paywallTitle: "需要 Plus 会员",
    paywallBody:
      "接收消息和发送文字永远免费。发送图片或语音消息需要 Plus 会员。",
    paywallViewPlans: "查看会员方案",
    paywallViewStatus: "查看会员状态",
    paywallRedirectNote: "可在会员页选择方案或恢复购买。",
    paywallNotNow: "暂不",
    voiceDraftPlay: "播放语音",
    voiceDraftDelete: "删除草稿",
    voiceDraftNeedsMembership: "语音已保留，发送需要会员。",
    purchaseFailed: "购买未完成，请重试。",
    membershipEnded: "会员已到期，可重新订阅。",
    errorConflict:
      "该订阅已绑定另一个 Keel 账号，或无法关联到当前账号。可在 App Store 管理订阅、使用原 Keel 账号登录，或联系支持。",
    errorValidation: "交易校验失败，请重新订阅或恢复购买。",
    errorUnavailable: "App Store 暂时不可用，请稍后重试。",
    errorNetwork: "无法连接服务器，请检查网络后重试。",
    errorGeneric: "会员状态更新失败，请重试。",
    conflictNeutralTitle: "会员未生效",
    conflictActiveTitle: "订阅正在另一个 Keel 账号生效",
    conflictActiveBody:
      "当前 Apple 账户（Apple ID）的订阅正在另一个 Keel 账号上生效，当前 Keel 账号无法使用、恢复或购买它。取消订阅不会把会员转移过来。可前往 App Store 管理订阅，或使用原 Keel 账号登录。",
    conflictExpiredTitle: "订阅绑定在另一个 Keel 账号",
    conflictExpiredBody:
      "当前 Apple 账户（Apple ID）的历史订阅已过期，并仍绑定在另一个 Keel 账号。再次订阅会沿用同一订阅记录，无法在当前 Keel 账号生效。请不要在此账号重复订阅。请使用原 Keel 账号登录；如原账号已删除、正在删除或无法登录，请重新检查或联系支持。",
    conflictUnknownTitle: "订阅绑定在另一个 Keel 账号",
    conflictUnknownBody:
      "当前 Apple 账户（Apple ID）的订阅记录已绑定另一个 Keel 账号，或无法关联到当前 Keel 账号，当前 Keel 账号无法购买或恢复此订阅。请使用原 Keel 账号登录，或联系支持。",
    conflictUnconfirmedBody:
      "暂时无法确认此订阅在当前 Keel 账号的归属，请不要重复订阅。请重新检查，或联系支持。",
    unboundActiveTitle: "订阅仍在 App Store 生效",
    unboundActiveBody:
      "此 Apple 账户（Apple ID）仍有一项 Keel 订阅在 App Store 生效，但无法在当前 Keel 账号使用或恢复。请在 App Store 中管理或取消该订阅；订阅结束后可重新订阅。",
    unboundUnknownTitle: "App Store 中的订阅记录",
    unboundUnknownBody:
      "此 Apple 账户（Apple ID）在 App Store 仍有 Keel 订阅记录，但无法在当前 Keel 账号使用或恢复。请在 App Store 中管理或取消该订阅后再重新订阅。",
    unboundEndedNote: "此前的订阅已结束，可重新订阅。",
    conflictRecentPurchaseNote:
      "如果你最近在 App Store 完成了购买但会员未生效，请在 App Store 管理订阅或联系支持。",
    conflictPurchaseTitle: "App Store 已完成此次交易，但会员未生效",
    conflictPurchaseBodyUnconfirmed:
      "App Store 已完成此次交易，但该订阅属于另一个 Keel 账号，或无法关联到当前 Keel 账号，未在当前账号生效。请勿重复购买。可前往 App Store 管理订阅；如需协助，请联系支持。",
    conflictPurchaseBody:
      "App Store 已完成此次交易，但该订阅属于另一个 Keel 账号，未在当前 Keel 账号生效。请勿重复购买。可前往 App Store 管理订阅；如需协助，请联系支持。",
    conflictManageStore: "在 App Store 中管理订阅",
    conflictRecheck: "重新检查",
    conflictRechecking: "正在检查…",
    conflictSupport: "联系支持",
    conflictSupportGuide:
      "若原 Keel 账号已删除或无法登录，请联系支持：设置 → 帮助与法律 → 支持。",
    conflictLoginHint:
      "如需使用此订阅，请在设置中退出当前 Keel 账号，并使用原 Keel 账号登录。",
    checkingEntitlement: "正在检查订阅状态…",
    probeFailedTitle: "暂时无法确认订阅状态",
    probeFailedBody:
      "暂时无法确认订阅状态，确认前无法订阅或恢复购买。请重试；也可以在 App Store 中管理订阅。",
    probeFailedRetry: "重试",
    expiredOwnNote: (date) => `会员已于 ${date} 到期，可重新订阅。`,
    addressBindingNotePurchasable:
      "订阅权益绑定当前地址；删除服务端账号或更换地址后，原订阅无法在当前地址恢复或使用。可在 App Store 管理订阅；若订阅仍属于另一个 Keel 账号，重新订阅不会迁移到这里。如原 Keel 账号已删除，请重新检查订阅状态后再订阅。",
  },
};

/** Resolves the membership strings for an OS locale (en fallback). */
export function membershipStrings(locale?: string | null): MembershipStrings {
  return MEMBERSHIP_STRINGS[resolveLocale(locale)];
}

/** Purchase channel derived from the server's audit-only membership source. */
export type MembershipPurchaseChannel = "app_store" | "google_play" | "unknown";

export function membershipPurchaseChannel(
  source: string | null | undefined,
): MembershipPurchaseChannel {
  const normalized =
    typeof source === "string" ? source.trim().toLowerCase() : "";
  if (normalized === "ios") {
    return "app_store";
  }
  if (normalized === "google_play" || normalized === "android") {
    return "google_play";
  }
  return "unknown";
}

/** Source-aware read-only channel note for cross-device membership views. */
export function membershipChannelNote(
  source: string | null | undefined,
  t: MembershipStrings,
): string {
  switch (membershipPurchaseChannel(source)) {
    case "app_store":
      return t.appStoreChannelNote;
    case "google_play":
      return t.googlePlayChannelNote;
    default:
      return t.managedChannelNote;
  }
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

/** Neutral page/paywall notice text (restore none/ended/pending not approved). */
export function membershipNoticeText(
  notice:
    | "membershipEnded"
    | "awaitingNotApproved"
    | "restoreNone"
    | null
    | undefined,
  t: MembershipStrings,
  active = false,
): string {
  if (notice === "membershipEnded") {
    return t.membershipEnded;
  }
  if (notice === "awaitingNotApproved") {
    return active ? t.awaitingNotApprovedSwitch : t.awaitingNotApproved;
  }
  if (notice === "restoreNone") {
    return t.restoreNone;
  }
  return "";
}

/** Localized failure text for a membership command error code. */
export function membershipErrorStrings(
  code: string | null | undefined,
  locale?: string | null,
): string {
  const t = membershipStrings(locale);
  switch (code) {
    case "MEMBERSHIP_CONFLICT":
      return t.errorConflict;
    case "INVALID_INPUT":
      return t.errorValidation;
    case "APPSTORE_UNAVAILABLE":
      return t.errorUnavailable;
    case "NETWORK":
      return t.errorNetwork;
    case "PURCHASE_FAILED":
      return t.purchaseFailed;
    default:
      return t.errorGeneric;
  }
}

function resolvedTimeZone(timeZone?: string): string {
  if (timeZone && timeZone.length > 0) {
    return timeZone;
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function zoneOffsetMinutes(untilMs: number, timeZone: string): number {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "longOffset",
    });
    const zoneName =
      formatter
        .formatToParts(new Date(untilMs))
        .find((part) => part.type === "timeZoneName")?.value ?? "GMT";
    const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(zoneName);
    if (!match) {
      return 0;
    }
    const sign = match[1] === "-" ? -1 : 1;
    return sign * (Number(match[2]) * 60 + Number(match[3] ?? "0"));
  } catch {
    return 0;
  }
}

/** Formats a UTC offset in minutes as `UTC+8`, `UTC+5:30`, `UTC-5`. */
export function formatMembershipUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(offsetMinutes);
  const hours = Math.floor(absolute / 60);
  const minutes = absolute % 60;
  return minutes === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(minutes).padStart(2, "0")}`;
}

export interface MembershipDateFormatOptions {
  /** IANA time zone; defaults to the device local zone. */
  timeZone?: string;
  /** Include the `(UTC+8)` / `（UTC+8）` annotation. */
  withZone?: boolean;
  /** Controls only the zone parentheses; digits stay locale-independent. */
  locale?: string | null;
}

/**
 * Shared membership date/time helper: local `YYYY-MM-DD HH:mm`, optionally
 * with the timezone annotation. All membership surfaces call this helper.
 */
export function formatMembershipDateTime(
  untilMs: number,
  options: MembershipDateFormatOptions = {},
): string {
  const timeZone = resolvedTimeZone(options.timeZone);
  const date = new Date(untilMs);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  let hour = part("hour");
  if (hour === "24") {
    hour = "00";
  }
  const base = `${part("year")}-${part("month")}-${part("day")} ${hour}:${part("minute")}`;
  if (!options.withZone) {
    return base;
  }
  const zone = formatMembershipUtcOffset(zoneOffsetMinutes(untilMs, timeZone));
  const zh = resolveLocale(options.locale) === "zh-Hans";
  return zh ? `${base}（${zone}）` : `${base} (${zone})`;
}

/** Backwards-compatible no-zone date+time helper for root/account rows. */
export function formatMembershipDate(
  untilMs: number,
  timeZone?: string,
): string {
  return formatMembershipDateTime(untilMs, { timeZone });
}

/** Formats the page/manage-dialog date with the localized timezone suffix. */
export function formatMembershipDateWithZone(
  untilMs: number,
  t: MembershipStrings,
  timeZone?: string,
): string {
  return formatMembershipDateTime(untilMs, {
    timeZone,
    withZone: true,
    locale: t.locale,
  });
}

/**
 * Auxiliary relative duration with the high-fidelity carry rules:
 * 59m59s → 1 hr; 1–2 days → 1 day H hr; ≥2 days → N days.
 */
export function formatMembershipRemaining(
  remainingMs: number,
  t: MembershipStrings,
): string {
  if (remainingMs <= 0) {
    return "";
  }
  const totalMin = Math.max(0, Math.ceil(remainingMs / 60_000));
  if (totalMin >= 1_440) {
    const days = Math.floor(totalMin / 1_440);
    const remainingHours = Math.floor((totalMin % 1_440) / 60);
    if (days === 1 && remainingHours > 0) {
      return t.relativeOneDayHours(remainingHours);
    }
    if (days === 1) {
      return t.relativeOneDay;
    }
    return t.relativeDays(days);
  }
  if (totalMin >= 60) {
    const hours = Math.floor(totalMin / 60);
    const minutes = totalMin % 60;
    return minutes === 0
      ? t.relativeHours(hours)
      : t.relativeHoursMinutes(hours, minutes);
  }
  return t.relativeMinutes(Math.max(1, totalMin));
}
