
export type Locale = "en" | "zh-Hans";

/** en is the fallback; zh-Hans follows a Simplified Chinese OS locale. */
export function resolveLocale(input?: string | null): Locale {
  const value = String(input ?? "").toLowerCase();
  if (value === "zh" || value === "zh-cn" || value === "zh-sg") {
    return "zh-Hans";
  }
  if (value.startsWith("zh-hans")) {
    return "zh-Hans";
  }
  return "en";
}

/**
 * Legal documents render as structured blocks, not plain text. The Licenses
 * entry keeps the current MIT text; publishing the real third-party dependency
 * list with its complete license texts remains a release gate before shipping.
 */
export type DocBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };

export interface DocContent {
  title: string;
  meta?: string;
  blocks: DocBlock[];
}

export interface Strings {
  brand: string;
  back: string;
  close: string;
  continue: string;
  retry: string;
  showPassword: string;
  hidePassword: string;

  /** Live-connection banner above the tab shell. */
  connection: {
    offline: string;
    offlineTerminal: string;
    reconnecting: string;
    pullHint: string;
    releaseHint: string;
  };

  /** D31 push recommendation and non-blocking prompt copy. */
  pushPrompt: {
    strongTitle: string;
    strongBody: string;
    strongPrimary: string;
    strongSecondary: string;
    enableFailed: string;
    weakTitleUndetermined: string;
    weakBodyUndetermined: string;
    weakTitleDenied: string;
    weakBodyDenied: string;
    weakEnable: string;
    weakRetry: string;
    weakOpenSettings: string;
    weakDismiss: string;
    weakEnableFailed: string;
  };

  /** App permissions center copy (design 2026-12-20 §9). */
  permission: {
    notifications: string;
    notificationsOn: string;
    notificationsOff: string;
    network: {
      title: string;
      openSettings: string;
      pathIos: string;
      pathAndroid: string;
    };
    microphone: string;
    camera: string;
    faceId: string;
    action: {
      manage: string;
    };
    banner: {
      updated: (name: string) => string;
      returnedAllowed: (name: string) => string;
      returnedStillOff: (name: string) => string;
      notAllowed: (name: string) => string;
      cancelled: string;
      requesting: string;
      d31Requesting: string;
      openingSettings: string;
      openingNotificationSettings: string;
    };
  };

  /** Unified onboarding permission setup flow (2026-12-22 redesign). */
  permissionSetup: {
    checkingNetwork: string;
    checkingNetworkHint: string;
    checkingNetworkAgain: string;
    networkTitle: string;
    networkBody: string;
    iosPath: string;
    androidPath: string;
    openSettings: string;
    retry: string;
    later: string;
    stillOffline: string;
  };

  stepOf: (step: number, total: number) => string;

  tabs: {
    label: string;
    chats: string;
    settings: string;
    chatsUnread: (count: number) => string;
    exitHint: string;
  };

  onboarding: {
    title: string;
    lede: string;
    create: { title: string; body: string };
    importChoice: { title: string; body: string };
    gateHint: string;
    dataNote: string;
    consent: {
      acceptLabel: string;
      before: string;
      terms: string;
      between1: string;
      privacy: string;
      between2: string;
      community: string;
      after: string;
      acceptFailed: string;
    };
    age: string;
    termsGate: {
      title: string;
      body: string;
      confirm: string;
      cancel: string;
    };
    mnemonic: {
      title: string;
      lede: string;
      copy: string;
      copyHint: string;
      copyFailed: string;
      written: string;
    };
    confirm: {
      title: string;
      lede: string;
      word: (position: number) => string;
      wrong: (position: number) => string;
      incomplete: string;
    };
    importStep: {
      title: string;
      lede: string;
      label: string;
      placeholder: string;
      wordsHelperEmpty: string;
      wordsHelperValid: (count: number) => string;
      wordsHelperInvalid: (count: number) => string;
      emptyError: string;
      countError: (count: number) => string;
      privacyNote: string;
      invalidPhrase: string;
      wordList: string;
      wordListPositions: (positions: number[]) => string;
      checksum: string;
    };
    previewFailed: string;
    password: {
      title: string;
      lede: (min: number) => string;
      label: string;
      confirmLabel: string;
      tooShort: (min: number) => string;
      mismatch: string;
      failed: string;
    };
    done: {
      title: string;
      nameLabel: string;
      namePlaceholder: string;
      nameHint: string;
      nameTooLong: string;
      nameEmptyHint: string;
      avatarNote: string;
      addressLabel: string;
      start: string;
    };
    notice: {
      title: string;
      lede: string;
      ack: string;
      hint: string;
      cta: string;
      next: string;
      scrollCue: string;
      items: {
        key: { title: string; body: string };
        receipt: { title: string; body: string };
        expiry: { title: string; body: string };
        duress: { title: string; body: string };
      };
    };
    docs: {
      terms: DocContent;
      privacy: DocContent;
      community: DocContent;
    };
    startupFailed: string;
  };

  /** Blocking gate after unlock when the accepted terms are behind. */
  terms: {
    title: string;
    body: string;
    versionAccepted: string;
    versionCurrent: string;
    version: (accepted: number, current: number) => string;
    accept: string;
    accepting: string;
    acceptFailed: string;
    exportDelete: string;
  };

  lock: {
    title: string;
    timeoutLede: string;
    defaultLede: string;
    bioInvalidated: string;
    passwordLabel: string;
    passwordPlaceholder: string;
    unlock: string;
    unlocking: string;
    usePassword: string;
    biometricPrompting: string;
    retryBiometrics: string;
    softLede: string;
    softUnavailable: string;
    biometricFailed: string;
    biometricLockout: (seconds: number) => string;
    emptyPassword: string;
    wrongPassword: string;
    failed: string;
    lockFailedTitle: string;
    lockFailedLede: string;
  };

  /** Full-screen gate after a terminal session end (4409/4403/4401). */
  sessionEnded: {
    title: string;
    body: string;
    help: string;
    relogin: string;
    confirmTitle: string;
    confirmBody: string;
    confirmVerifyNote: string;
    confirm: string;
    cancel: string;
    verifyTitle: string;
    verifyBody: string;
    unlock: string;
    busy: string;
    reloginProgress: string;
    retry: string;
    offline: string;
    failed: string;
    again: string;
    expiredTitle: string;
    expiredBody: string;
  };

  home: {
    lockNow: string;
    settings: string;
    networkFailed: string;
  };

  /** Neutral "can't connect" dialog; never says a permission was denied. */
  network: {
    unreachable: {
      title: string;
      body: string;
      iosFirstUse: string;
      iosPath: string;
      androidPath: string;
    };
    openSettings: string;
    retry: string;
    later: string;
  };

  chats: {
    title: string;
    loading: string;
    checking: string;
    retrying: string;
    emptyTitle: string;
    emptyBody: string;
    newChat: string;
    myInfo: string;
    myInfoDesc: string;
    addSomeone: string;
    addSomeoneDesc: string;
    requests: string;
    requestsAria: (count: number) => string;
    pending: string;
    noMessages: string;
    newMessage: string;
    requestExpired: string;
    unreadAria: (count: number) => string;
    pin: string;
    unpin: string;
    markUnread: string;
    markRead: string;
    swipeUnreadShort: string;
    swipeReadShort: string;
    fold: string;
    unfold: string;
    delete: string;
    deleteLocalChat: string;
    markedUnread: string;
    pinned: string;
    pinnedAria: string;
    foldedTitle: string;
    foldedState: string;
    foldedCount: (count: number) => string;
    foldedUnread: (count: number) => string;
    foldedExpand: string;
    foldedCollapse: string;
    foldedNote: string;
    actionsHint: string;
    actionsTitle: string;
    cancel: string;
    deleteTitle: string;
    deleteBody: string;
    deleteConfirm: string;
    deletedToast: string;
    actionFailed: string;
    deleteFailed: string;
    errorTitle: string;
    errorNetwork: string;
    errorOffline: string;
    errorGeneric: string;
    errorRef: (code: string) => string;
    rateLimitTitle: string;
    rateLimitBody: string;
    rateLimitWait: (clock: string) => string;
    rateLimitRetry: (clock: string) => string;
  };

  /** Share your address full-screen page actions and feedback. */
  shareAddress: {
    title: string;
    addressLabel: string;
    copyAddress: string;
    lede: string;
    save: string;
    saved: string;
    saveFailed: string;
  };

  chat: {
    loading: string;
    inputPlaceholder: string;
    send: string;
    sendToCurrentChat: string;
    cancel: string;
    pendingNotice: string;
    newMessages: string;
    pendingPlaceholder: string;
    blockedNotice: string;
    blockedSend: string;
    blockedSendOwn: string;
    expiredRequestNotice: string;
    notDeliveredNotice: string;
    blockedPlaceholder: string;
    textNearLimit: (limitKib: number) => string;
    textTooLong: (limitKib: number) => string;
    sendFailed: string;
    sending: string;
    sent: string;
    delivered: string;
    failed: string;
    expired: string;
    loadFailed: string;
    loadEarlier: string;
    loadingEarlier: string;
    retryEarlier: string;
    attach: string;
    attachLibrary: string;
    attachCamera: string;
    attachLibraryHint: string;
    attachCameraHint: string;
    attachPrivacyNote: string;
    photo: string;
    photoPreview: string;
    sendingPhoto: string;
    mediaEncrypting: string;
    mediaUploadedWaiting: string;
    mediaUploading: string;
    outboxQueued: string;
    outboxSyncing: string;
    mediaDownloading: string;
    mediaDecrypting: string;
    mediaWriting: string;
    attachFailed: string;
    recordVoice: string;
    recordBusy: string;
    recordingReleaseToSend: string;
    recordingSlideToCancel: string;
    recordingReleaseToCancel: string;
    recordingLimitReached: string;
    microphoneDeniedTitle: string;
    microphoneDeniedBody: string;
    cameraDeniedTitle: string;
    cameraDeniedBody: string;
    openSettings: string;
    mediaLoadFailed: string;
    mediaUnavailable: string;
    voiceLoadFailed: string;
    voicePlaybackFailed: string;
    voiceSendFailed: string;
    mediaSendFailed: string;
    mediaTooLarge: string;
    mediaFormatUnsupported: string;
    downloadProgress: (percent: string) => string;
    membersOnlyShort: string;
    play: string;
    pause: string;
    buffering: string;
    voiceMessage: string;
    playThroughSpeaker: string;
    reply: string;
    info: string;
    messageDetails: string;
    from: string;
    sentAt: string;
    status: string;
    receivedByServer: string;
    received: string;
    copyMessage: string;
    replyUnavailable: string;
    you: string;
    cancelReply: string;
    voice: string;
    quoteFrom: (name: string) => string;
    quotePhotoPreview: string;
    playThroughEarpiece: string;
    playingThroughHeadphones: string;
    playingThroughBluetooth: string;
    voiceMutedHint: string;
    voiceRouteFailed: string;
    voiceUnplayedAria: string;
    zoomHint: string;
    zoomHintBrowse: string;
    previousPhoto: string;
    nextPhoto: string;
    viewerPosition: (current: number, total: number) => string;
    viewerPrivacyNote: string;
    voiceAria: (duration: string) => string;
    playbackComingSoon: string;
    unknownMessage: string;
    undecodableMessage: string;
    viewContact: string;
    reportConversation: string;
    envelope: {
      title: string;
      hint: string;
      decrypting: string;
      errorTitle: string;
      errorHint: string;
      unavailable: string;
      ariaIncoming: string;
      ariaOutgoing: string;
      ariaBusy: string;
      shownLive: string;
      errorLive: string;
    };
  };

  media: {
    pick: {
      partial: (total: number, failed: number) => string;
      allFailed: string;
      max: string;
    };
    busy: string;
  };

  /** In-app photo picker ("Recents" sheet). */
  photoPicker: {
    recents: string;
    albums: string;
    switchAlbumAria: string;
    expandAria: string;
    viewPhotoAria: string;
    preview: string;
    original: string;
    send: string;
    sending: string;
    loading: string;
    empty: string;
    loadFailed: string;
    forbiddenTitle: string;
    forbiddenBody: string;
    selectAria: string;
    deselectAria: string;
    previewPosition: (current: number, total: number) => string;
  };

  requests: {
    title: string;
    loading: string;
    emptyTitle: string;
    emptyBody: string;
    accept: string;
    acceptBusy: string;
    retrying: string;
    reject: string;
    block: string;
    show: string;
    filtered: string;
    filteredNotice: string;
    newRequest: string;
    rejectTitle: string;
    rejectBody: string;
    rejectConfirm: string;
    rejectedToast: string;
    cancel: string;
    actionFailed: string;
    errorTitle: string;
    errorNetwork: string;
    errorOffline: string;
    errorGeneric: string;
    errorRef: (code: string) => string;
    envelope: {
      aria: string;
    };
  };

  newChat: {
    title: string;
    addressLabel: string;
    addressPlaceholder: string;
    messageLabel: string;
    messagePlaceholder: string;
    next: string;
    sendRequest: string;
    requestNote: string;
    checking: string;
    sending: string;
    invalidAddress: string;
    notFound: string;
    networkError: string;
    failed: string;
    blocked: string;
    blockedOwn: string;
    hint: string;
    scan: string;
    scanSubtitle: string;
    required: string;
    toLabel: string;
    changeAddress: string;
    changeAddressAria: string;
    sendHint: string;
    ownAddress: string;
    viewMyInfo: string;
    checkFailed: string;
  };

  /** Inline message link recognition and confirmation sheet copy. */
  messageLink: {
    addressTitle: string;
    ownAddressNote: string;
    sendMessage: string;
    linkTitle: string;
    hostLabel: string;
    urlLabel: string;
    open: string;
    copyLink: string;
    linkCopied: string;
    copyLinkFailed: string;
    openFailed: string;
  };

  scan: {
    title: string;
    hint: string;
    manual: string;
    torchOn: string;
    torchOff: string;
    deniedTitle: string;
    deniedBody: string;
    restrictedTitle: string;
    restrictedBody: string;
    openSettings: string;
    unavailableTitle: string;
    unavailableBody: string;
    startFailedTitle: string;
    startFailedBody: string;
    readFailedTitle: string;
    readFailedBody: string;
    retry: string;
    notKeel: string;
    badChecksum: string;
    ownAddress: string;
    multiple: string;
    success: string;
  };

  blocked: {
    loading: string;
    emptyTitle: string;
    emptyBody: string;
    block: string;
    blocking: string;
    blockFailed: string;
    blockConfirmTitle: string;
    blockConfirmHide: string;
    blockConfirmPush: string;
    blockConfirmSend: string;
    blockConfirmUndo: string;
    blockedToast: string;
    unblock: string;
    unblocking: string;
    note: string;
    unblocked: string;
    actionFailed: string;
    errorTitle: string;
    errorNetwork: string;
    errorGeneric: string;
    errorRef: (code: string) => string;
  };

  /** Demo package only; production bundles never register these rows. */
  demo: {
    badge: string;
    localOnly: string;
    chatNotice: string;
    settingsRow: string;
    title: string;
    explain: string;
    restart: string;
    restartHint: string;
    reset: string;
    resetDone: string;
    requestPreview: string;
    spamPreview: string;
    reportedTag: string;
    incoming: readonly string[];
    outgoing: readonly string[];
  };

  report: {
    title: string;
    close: string;
    alsoBlock: string;
    cancel: string;
    lede: string;
    categoryHint: string;
    submitting: string;
    categories: Record<
      "spam" | "harassment" | "csam" | "other",
      string
    >;
    receiptTitle: string;
    receiptIdLabel: string;
    receiptTimeLabel: string;
    receiptDone: string;
    receiptNote: string;
    blockFailedNote: string;
    errorNetwork: string;
    errorInvalid: string;
    errorRateLimited: string;
    rateLimitWait: (clock: string) => string;
    errorGeneric: string;
    retryHint: string;
    targetLine: (label: string) => string;
    messageMenuTitle: string;
    headerMenuTitle: string;
    copy: string;
    report: string;
    copyFailed: string;
    messageCopied: string;
    copyImage: string;
    imageCopied: string;
    imageCopyFailed: string;
  };

  profile: {
    contactTitle: string;
    loading: string;
    loadFailed: string;
    avatar: string;
    pickerTitle: string;
    pickerHint: string;
    emoji: string;
    scenery: string;
    reroll: string;
    done: string;
    nicknamePlaceholder: string;
    nicknameCount: (count: number) => string;
    nicknameEmpty: string;
    nicknameTooLong: string;
    nicknameInvalid: string;
    addressLabel: string;
    copyAddress: string;
    addressCopied: string;
    copyFailed: string;
    noteLabel: string;
    notePlaceholder: string;
    noteSaved: string;
    noteUnset: string;
    noteHint: string;
    noteCount: (count: number) => string;
    noteTooLong: string;
    noteInvalid: string;
    save: string;
    saveFailed: string;
    cancel: string;
    edit: string;
  };

  account: {
    title: string;
    addressGroup: string;
    qrTitle: string;
    changeAvatar: string;
    changeNickname: string;
    showQr: string;
    qrHint: string;
    exportMnemonic: string;
    requiresPassword: string;
    dangerZone: string;
    logoutKeeps: string;
    deleteEntry: string;
    deleteTitle: string;
    consequences: string[];
    consequenceSubscription: string;
    consequenceServer: string[];
    subWarningTitle: string;
    subWarningBody: (store: string) => string;
    subWarningNote: string;
    subManage: string;
    subManageFailed: string;
    subStoreGuide: string;
    subAfterDelete: string;
    cancelSubPromptTitle: string;
    cancelSubPromptBody: string;
    cancelSubPromptIos: string;
    cancelSubPromptAndroid: string;
    cancelSubPromptStillAvailable: string;
    cancelSubPromptNow: string;
    cancelSubPromptLater: string;
    cancelSubPromptOpening: string;
    cancelSubPromptOpenFailed: string;
    cancelSubPromptRetry: string;
    cancelSubPromptUnavailable: string;
    cancelSubPromptOffline: string;
    passwordLabel: string;
    passwordPlaceholder: string;
    wrongPassword: string;
    understandLocal: string;
    understandServer: string;
    choiceLegend: string;
    choiceLocal: string;
    choiceLocalNote: string;
    choiceServer: string;
    choiceServerNote: string;
    offlineNote: string;
    offlineServerChoiceNote: string;
    stepScope: string;
    stepVerify: string;
    stepReview: string;
    stepProgress: (current: number, total: number) => string;
    next: string;
    previous: string;
    required: string;
    passwordHint: string;
    needAgree: string;
    deleteLocal: string;
    deleteEverywhere: string;
    confirmTitle: string;
    confirmTitleLocal: string;
    confirmBody: (server: boolean) => string;
    confirmDeleteAnyway: string;
    confirm: string;
    cancel: string;
    progressServerTitle: string;
    progressServerBody: string;
    progressLocalTitle: string;
    progressLocalOnlyTitle: string;
    progressLocalOnlyBody: string;
    progressSubscriptionNote: string;
    progressNote: string;
    deleteErrorTitle: string;
    deleteErrorBody: string;
    deleteErrorOffline: string;
    deleteErrorTimeout: string;
    deleteErrorRetry: string;
    deleteErrorRetrying: string;
    doneLocal: string;
    errorNetwork: string;
    errorInvalid: string;
    errorGeneric: string;
    retryHint: string;
  };

  exportSecret: {
    intro: string[];
    beginFailed: string;
    passwordTitle: string;
    passwordMnemonic: string;
    wrongPassword: string;
    failed: string;
    exportAction: string;
    warningBar: string;
    warningRisk: string;
    autoHideIn: (seconds: number) => string;
    autoHideImmediate: string;
    copyHintMnemonic: string;
    wordLabel: (position: number, word: string) => string;
    copy: string;
    copiedWarning: string;
    copyFailed: string;
    done: string;
    backAndClear: string;
  };

  settings: {
    title: string;
    groups: {
      general: string;
      security: string;
      membership: string;
      help: string;
      about: string;
    };
    rows: {
      membership: string;
      support: string;
      reportAbuse: string;
      about: string;
      communityReporting: string;
      terms: string;
      privacy: string;
      licenses: string;
      productBoundary: string;
    };
    docs: {
      licenses: DocContent;
      productBoundary: DocContent;
      communityReporting: DocContent;
    };
    aboutPage: {
      version: string;
      legal: string;
      product: string;
    };
    linkUnavailable: string;
    account: {
      you: string;
      free: string;
      plus: string;
      lockNow: string;
      lockFailed: string;
      lockStuckTitle: string;
      lockStuckBody: string;
      lockStuckRetry: string;
    };
    securityGroups: {
      lock: string;
    };
    appearance: {
      title: string;
      system: string;
      light: string;
      dark: string;
    };
    lockPassword: string;
    autoLock: {
      title: string;
      hint: string;
      changed: string;
      describe: (minutes: number) => string;
    };
    autoLockValue: (minutes: number) => string;
    autoDecrypt: {
      label: string;
      desc: string;
      readFailed: string;
      saveFailed: string;
    };
    disappearing: {
      title: string;
      loading: string;
      off: string;
      nextSignIn: string;
      day1: string;
      days3: string;
      days7: string;
      note: string;
      nextSignInNote: string;
      readFailed: string;
    };
    address: {
      title: string;
      copy: string;
      copied: string;
      copyFailed: string;
    };
    passwordPrompt: string;
    passwordLabel: string;
    passwordPlaceholder: string;
    save: string;
    cancel: string;
    wrongPassword: string;
    actionFailed: string;
    biometricsHint: string;
    biometry: string;
    biometryIos: string;
    biometryTouchId: string;
    biometryAndroid: string;
    biometryMacos: string;
    biometryWindows: string;
    biometryUnavailable: string;
    biometryNotEnrolled: string;
    biometricConfirmTitle: (name: string, on: boolean) => string;
    biometricTurnOn: string;
    biometricTurnOff: string;
    changePassword: string;
    currentPasswordLabel: string;
    newPasswordLabel: string;
    confirmPasswordLabel: string;
    duressPassword: string;
    duressOn: string;
    duressOff: string;
    duressLabel: string;
    duressConfirmLabel: string;
    duressEnableNote: string;
    duressDisableNote: string;
    duressConfirmOn: string;
    duressConfirmOff: string;
    duressTurnOn: string;
    duressTurnOff: string;
    blockedAccounts: string;
    logout: string;
    logoutConfirmTitle: string;
    logoutConfirmBody: string;
    logoutConfirm: string;
    logoutFailed: string;
    invalidPassword: string;
    passwordMismatch: string;
    passwordHint: string;
    passwordTooShort: string;
    passwordRejected: string;
    passwordChanged: string;
    duressSameAsPassword: string;
    saved: string;
    permissions: string;
    permissionDenied: string;
    permissionRestricted: string;
    permissionOpenSettings: string;
    permissionReadFailed: string;
    storage: {
      title: string;
      cache: string;
      viewCache: string;
      thumbnails: string;
      logs: string;
      orphanTemp: string;
      other: string;
      userData: string;
      database: string;
      databaseNote: string;
      mediaStore: string;
      mediaStoreNote: string;
      drafts: string;
      draftsNote: string;
      autoCleanup: string;
      daily: string;
      weekly: string;
      monthly: string;
      clear: string;
      clearing: string;
      confirm: string;
      confirmTitle: string;
      confirmBody: string;
      freed: (size: string) => string;
      partial: (size: string) => string;
      skipped: (count: number) => string;
      failed: string;
      cacheNote: string;
      approx: (size: string) => string;
      statsUnavailable: string;
    };
  };
}

const en: Strings = {
  brand: "Keel",
  back: "Back",
  close: "Close",
  continue: "Continue",
  retry: "Retry",
  showPassword: "Show password",
  hidePassword: "Hide password",
  connection: {
    offline: "Can't connect. Pull to reconnect",
    offlineTerminal: "Can't connect",
    reconnecting: "Reconnecting…",
    pullHint: "Pull to reconnect",
    releaseHint: "Release to reconnect",
  },
  pushPrompt: {
    strongTitle: "Get notified of new messages",
    strongBody:
      "Keel only alerts you when a new message arrives. It never shows the message content or who sent it. You can turn notifications off anytime in Settings.",
    strongPrimary: "Turn on notifications",
    strongSecondary: "Not now",
    enableFailed: "Couldn’t turn on notifications. Try again.",
    weakTitleUndetermined: "Get notified of new messages",
    weakBodyUndetermined:
      "Get notified when a new message arrives. Message content and sender stay hidden.",
    weakTitleDenied: "Notifications are off",
    weakBodyDenied:
      "Notifications are off. Go to system settings to allow notifications.",
    weakEnable: "Turn on notifications",
    weakRetry: "Try again",
    weakOpenSettings: "Open Settings",
    weakDismiss: "Ignore",
    weakEnableFailed: "Couldn’t turn on notifications. Try again.",
  },
  permission: {
    notifications: "Notifications",
    notificationsOn: "On",
    notificationsOff: "Off",
    network: {
      title: "Network",
      openSettings: "Open Settings",
      pathIos: "Adjust in Settings → Cellular → Keel → Wireless Data",
      pathAndroid:
        "Adjust in system app settings or data usage (varies by device)",
    },
    microphone: "Recording & microphone",
    camera: "Camera",
    faceId: "Face ID",
    action: {
      manage: "Manage",
    },
    banner: {
      updated: (name) => `Permission updated: ${name} is now allowed.`,
      returnedAllowed: (name) =>
        `Returned from system settings and rechecked: ${name} is now allowed.`,
      returnedStillOff: (name) =>
        `Returned from system settings and rechecked: ${name} is still off.`,
      notAllowed: (name) =>
        `${name} is off. Tap again to open system settings.`,
      cancelled: "Cancelled; permission state did not change.",
      requesting: "Requesting system permission…",
      d31Requesting: "Requesting notification permission…",
      openingSettings: "Opening the matching system settings page…",
      openingNotificationSettings: "Opening system notification settings…",
    },
  },
  permissionSetup: {
    checkingNetwork: "Checking your network",
    checkingNetworkHint: "If your system asks, choose Allow.",
    checkingNetworkAgain: "Confirming your connection",
    networkTitle: "Turn on network access",
    networkBody:
      "Keel needs network access to send messages and sync. Allow Keel to use wireless data, then come back and try again.",
    iosPath:
      "Settings → Cellular → Keel → Wireless Data → WLAN & Cellular Data",
    androidPath: "Settings → Apps → Keel → Data usage (varies by device)",
    openSettings: "Open Settings",
    retry: "Retry",
    later: "Later",
    stillOffline: "Still can’t connect",
  },
  stepOf: (step, total) => `${step} / ${total}`,
  tabs: {
    label: "Navigation",
    chats: "Chats",
    settings: "Settings",
    chatsUnread: (count) => `Chats, ${count} unread`,
    exitHint: "Press back again to exit",
  },
  onboarding: {
    title: "Create or import",
    lede: "Your identity is created on this device.",
    create: {
      title: "Create new identity",
      body: "You’ll write down 12 words, then set a password.",
    },
    importChoice: {
      title: "Import recovery phrase",
      body: "Restore an existing address with your recovery phrase.",
    },
    gateHint: "Accept the terms below to continue.",
    dataNote:
      "Keel sends your chat address, nickname, profile photo and message metadata to its relay to deliver messages and notifications. If you allow notifications, your push token and platform are sent to our own relay and used only to deliver generic alerts through Apple Push Notification service (iOS) or Google Firebase Cloud Messaging (Android). Encrypted messages are deleted after 7 days or on delivery. Nothing is sent before you continue.",
    consent: {
      acceptLabel: "Accept the terms",
      before: "I accept the ",
      terms: "Terms of Service",
      between1: ", ",
      privacy: "Privacy Policy",
      between2: " and ",
      community: "Community Guidelines",
      after: ".",
      acceptFailed: "Couldn’t record your acceptance. Try again.",
    },
    age: "You must be 17 or older.",
    termsGate: {
      title: "Accept the terms?",
      body: "To create or import an identity you need to accept the Terms of Service, Privacy Policy and Community Guidelines.",
      confirm: "Agree and continue",
      cancel: "Not now",
    },
    mnemonic: {
      title: "Your recovery phrase",
      lede: "Write these 12 words down. Never share them.",
      copy: "Copy",
      copyHint:
        "Copied. Don't paste it into chats, email, or notes — other apps can read the clipboard.",
      copyFailed: "Could not copy. Write the words down manually.",
      written: "I wrote it down",
    },
    confirm: {
      title: "Confirm 3 words",
      lede: "Select the correct word at each position.",
      word: (position) => `Word #${position}`,
      wrong: (position) => `Wrong word at position ${position}. Try again.`,
      incomplete: "Confirm all 3 words.",
    },
    importStep: {
      title: "Import recovery phrase",
      lede: "Paste or type your recovery phrase.",
      label: "Recovery phrase",
      placeholder: "abandon ability able …",
      wordsHelperEmpty: "12, 15, 18, 21 or 24 words",
      wordsHelperValid: (count) =>
        `${count} word${count === 1 ? "" : "s"} ✓`,
      wordsHelperInvalid: (count) =>
        `${count} word${count === 1 ? "" : "s"} · 12, 15, 18, 21 or 24`,
      emptyError: "Enter your recovery phrase.",
      countError: (count) =>
        `You entered ${count} word${count === 1 ? "" : "s"}. Use 12, 15, 18, 21 or 24.`,
      privacyNote: "Your recovery phrase stays on this device.",
      invalidPhrase:
        "That recovery phrase is invalid. Check the word spelling and order.",
      wordList:
        "Some words aren’t in the recovery phrase list. Check the spelling.",
      wordListPositions: (positions) => {
        const list = positions.map((position) => `word ${position}`).join(", ");
        if (positions.length === 1) {
          return `A word isn’t in the recovery phrase list (${list}). Check the spelling.`;
        }
        return `Some words aren’t in the recovery phrase list (${list}). Check the spelling.`;
      },
      checksum:
        "The recovery phrase didn’t check out. Check the word order.",
    },
    previewFailed: "Couldn’t show your recovery phrase. Try again.",
    password: {
      title: "Set a local password",
      lede: (min) => `At least ${min} characters. The server never sees it.`,
      label: "Password",
      confirmLabel: "Confirm password",
      tooShort: (min) => `Use at least ${min} characters.`,
      mismatch: "The two passwords do not match.",
      failed: "Something went wrong. Try again.",
    },
    done: {
      title: "Set your nickname",
      nameLabel: "Your name (required)",
      namePlaceholder: "Your name",
      nameHint: "Contacts will see this name.",
      nameTooLong: "Use 24 characters or fewer.",
      nameEmptyHint: "Enter a name to continue.",
      avatarNote: "You can change your avatar later in Settings.",
      addressLabel: "Your address",
      start: "Start",
    },
    notice: {
      title: "Four things to know before you start",
      lede: "Keel works differently from most chat apps. Take a moment to read these four points.",
      ack: "I have read and understand these four points",
      hint: "Next, Keel will connect to the network to send messages and ask for notification permission to alert you.",
      cta: "I understand — get started",
      next: "Next",
      scrollCue: "Scroll to see all four ↓",
      items: {
        key: {
          title: "Your key stays with you",
          body: "Messages are end-to-end encrypted. Your recovery phrase is effectively your private key — only you hold it. If you lose it, we can’t recover it for you.",
        },
        receipt: {
          title: "Deleted on receipt, no history on a new device",
          body: "Once the recipient’s device confirms receipt, the server immediately deletes the message content and keeps no copy of received messages. Switching devices or importing your account again won’t bring back your chat history.",
        },
        expiry: {
          title: "Unreceived after 7 days, deleted",
          body: "If a message isn’t received within 7 days, the server deletes it and the recipient will never get it. Turn on notifications so you’re alerted in time.",
        },
        duress: {
          title: "Self-destruct password erases Keel data on this device",
          body: "If you turn on the self-destruct password, entering it on the unlock screen silently erases all Keel data on this device, including your local account. It can’t be undone — you’ll need your recovery phrase to import your account again.",
        },
      },
    },
    docs: {
      terms: {
        title: "Terms of Service",
        meta: "Effective date: December 25, 2026",
        blocks: [
          { kind: "paragraph", text: "These terms govern your use of Keel, a product of OmniWin Technologies LLC (\"OmniWin\", \"we\"). By using Keel, you agree to these terms. If you do not agree, do not use the app." },
          { kind: "heading", text: "The service" },
          { kind: "paragraph", text: "Keel is an end-to-end encrypted messenger. It does not use a phone number or email; your address is derived from keys generated on your device. There is no separate account registration: your address is your identity. Messages and media are encrypted on your device and decrypted only on the recipient's device. You are responsible for your device, your password, and your recovery phrase. If you lose them, we cannot recover your keys or your messages." },
          { kind: "heading", text: "Demo builds" },
          { kind: "paragraph", text: "A demo build provided for app-store review may include sample, read-only conversations and demo data stored only on the device. Demo mode is visibly labeled and can be reset in the app. It does not add hidden features to release builds, and real messages still use the production service." },
          { kind: "heading", text: "Accounts and acceptable use" },
          { kind: "paragraph", text: "You are responsible for activity under your address. Do not use Keel unlawfully, interfere with its operation, attempt unauthorized access, or abuse other users or systems. Do not send or share child sexual abuse material. We may mute or permanently ban addresses for violations, including based on reports from other users." },
          { kind: "paragraph", text: "A first message from an unknown sender waits in Requests until you accept or reject it. You can block addresses and report abuse from the app; reports are address-level and may lead to automatic restrictions on the reported address." },
          { kind: "heading", text: "Free service and membership" },
          { kind: "paragraph", text: "Sending text messages is free. Receiving messages is never limited. A membership lets you send photos and voice messages, and other non-text types when we make them available. Membership is an auto-renewing subscription: $105.99 per quarter (90 days) or $359.99 per year (365 days). It renews automatically at the end of each period and the same price is charged for the next period, unless you cancel before the current period ends. On iOS, purchases are billed through the App Store; on Android, through Google Play. We do not offer purchases on the web or desktop." },
          { kind: "paragraph", text: "Prices and features are shown at checkout, and taxes may apply. Membership is tied to your address. You can cancel at any time from “Manage subscription” in the app, or in your store subscription settings: on iOS, open Settings → your Apple ID → Subscriptions (or App Store → your account → Subscriptions); on Android, open Google Play → Payments & subscriptions → Subscriptions. After you cancel, your membership remains active until the end of the current paid period and does not renew or charge again. When a membership ends, you keep your message history and can still send text messages; sending non-text messages stops until you subscribe again. Because your address can only be restored with your recovery phrase, keep it safe: if you lose the phrase, the remaining membership time cannot be transferred to another address, but you can still cancel the subscription in the App Store or Google Play." },
          { kind: "heading", text: "Your content" },
          { kind: "paragraph", text: "You are responsible for the messages you send and the profile you set on your device. A nickname you choose travels inside the encrypted message envelope and is visible to a recipient only once the recipient receives your message; the server does not store or log it in readable form. Avatars are chosen from a built-in set of preset images; uploads are not supported, so avatars are not user content. You grant us the limited permission needed to transmit and temporarily store ciphertext so the service can work." },
          { kind: "heading", text: "Account deletion" },
          { kind: "paragraph", text: "You can delete your account in the app. By default this clears data on your device only; when online, you can also choose to delete your server-side account, which removes your directory entry, membership, login sessions, devices and push tokens, messages and relationships, requests and blocks, and media and avatar objects. Deleting server-side data is irreversible: even if you keep your recovery phrase, your message history and relationships cannot be restored. Report records are retained as described in our Privacy Policy. Deleting your account doesn’t cancel an auto-renewing App Store or Google Play subscription; cancel it separately in the store. You can still cancel it in your store subscription settings after deleting your account or uninstalling the app. Deleting your server-side account also removes membership, purchase records and subscription bindings, which can’t be restored; cancel the current subscription in the store before subscribing again. When also deleting the server account, the server deletes first and this device is erased only after the server confirms deletion. Keep the app open during deletion; you can’t go back, sign in, restore purchases or subscribe again while deletion is in progress." },
          { kind: "heading", text: "Availability and changes" },
          { kind: "paragraph", text: "We may update, change, or discontinue features. Undelivered ciphertext, including media, expires after 7 days; delivered ciphertext and media are deleted from the server once the recipient's device confirms receipt." },
          { kind: "heading", text: "Refunds" },
          { kind: "paragraph", text: "See our Refund Policy. App Store purchases are refunded by Apple and Google Play purchases by Google, each under its own rules." },
          { kind: "heading", text: "Disclaimers" },
          { kind: "paragraph", text: "The service is provided \"as is\" to the extent permitted by law, without warranties of merchantability, fitness for a particular purpose, or non-infringement." },
          { kind: "heading", text: "Limitation of liability" },
          { kind: "paragraph", text: "To the extent permitted by law, OmniWin is not liable for indirect, incidental, or consequential damages, or for lost profits or data, arising from use of the service." },
          { kind: "heading", text: "Governing law" },
          { kind: "paragraph", text: "These terms are governed by the laws of Wyoming, USA, without regard to conflict-of-law rules. Mandatory consumer protections in your place of residence are unaffected." },
          { kind: "heading", text: "Changes" },
          { kind: "paragraph", text: "We may update these terms; the effective date above will change when we do. Material changes may require you to accept the revised terms before you can continue using the app. Continued use after an update means you accept the revised terms." },
          { kind: "heading", text: "Contact" },
          { kind: "paragraph", text: "Questions about these terms: omniwin@dessage.org." },
        ],
      },
      privacy: {
        title: "Privacy Policy",
        meta: "Effective date: December 25, 2026",
        blocks: [
          { kind: "paragraph", text: "Keel is an end-to-end encrypted messenger from OmniWin Technologies LLC (\"OmniWin\", \"we\"). This policy explains what we process, why, and the choices you have. It applies to the Keel apps and this website." },
          { kind: "heading", text: "What Keel protects" },
          { kind: "paragraph", text: "Messages and media are encrypted on your device and decrypted only on the recipient's device. Your private keys and recovery phrase are generated and stored on your device and are never sent to us. The server relays and temporarily stores ciphertext only; it does not receive the keys needed to read your content." },
          { kind: "heading", text: "What we process" },
          {
            kind: "list",
            items: [
              "Identity and keys: your address and public keys. Keel does not use an email address, phone number, or real name. A nickname is text you choose yourself; it travels inside the encrypted message envelope and becomes visible to a recipient only once the recipient receives your message — until then they see only your address. The server does not store or log nicknames in readable form and does not review them. Avatars are chosen from a built-in set of preset images; uploads are not supported, so avatars are not user content.",
              "Message delivery: ciphertext, sender and recipient addresses, timestamps, sequence numbers, delivery state, and ciphertext size. We store this metadata to route messages and manage delivery. IP addresses are processed for rate limiting and abuse prevention and are not stored with message records.",
              "Device: a device identifier and last-seen time, used for login and device management.",
              "Media delivery: encrypted media and related metadata such as size, status, and expiration time, stored in Cloudflare R2 so the recipient can download it. The server cannot read the media content.",
              "Relationships and blocks: message requests, accepted relationships, and your block list, stored on the server so requests can be handled and unwanted messages filtered.",
              "Local data: your recovery phrase and keys stay on your device, protected by a password-derived keystore; the message store holds ciphertext only, and the database is protected by your device's full-disk encryption and app sandbox. Contact notes you add are stored only on your device and are never uploaded.",
              "Membership: your membership status and its validity period.",
              "Payments: processed by Apple on iOS (App Store) and by Google on Android (Google Play). We receive the purchase result and transaction details, such as product, transaction ID, and purchase and expiry dates; we do not receive full card numbers.",
              "Reports: the reported address, the category you choose, the report time, and your own address stored only as a keyed one-way hash. We do not collect message content, message IDs, or plaintext with a report. Reports are assessed against automated thresholds that may temporarily mute or permanently ban the reported address, and we do not promise a reply to individual reports.",
              "Support: the content of messages you send to our support address.",
              "Technical data: our hosting provider, Cloudflare, processes standard request data such as IP address, time, and requested URL to deliver and protect the service.",
            ],
          },
          { kind: "heading", text: "What we do not collect" },
          { kind: "paragraph", text: "Keel does not require an email address, phone number, or real name to create or use an identity. It does not include advertising, analytics, or crash-reporting SDKs, does not use advertising identifiers, and does not track you across other apps or websites. Push notifications are on by default; we never use the push token to read or profile your messages. If you allow notifications, your push token and platform are sent to our own relay and used only to deliver generic alerts through Apple Push Notification service (iOS) or Google Firebase Cloud Messaging (Android). Alerts never include message content or the sender, and you can turn notifications off anytime in Settings. Nicknames travel only inside encrypted message envelopes and are not stored on the server in readable form; avatars are chosen from a built-in set, so there is no avatar upload." },
          { kind: "heading", text: "How we use data" },
          { kind: "paragraph", text: "We use data to provide and secure the service, deliver messages and media, manage membership, process payments, respond to support requests, prevent abuse and enforce rate limits, and comply with law. IP addresses are used for rate limiting and abuse prevention only, and rate-limit counters expire within 48 hours. Keel has no ads, no analytics SDK, and no cross-app tracking, and we do not sell personal information." },
          { kind: "heading", text: "Retention" },
          { kind: "paragraph", text: "Undelivered message ciphertext is kept for at most 7 days and then deleted." },
          { kind: "paragraph", text: "Delivered ciphertext is deleted from the server once the recipient's device confirms receipt." },
          { kind: "paragraph", text: "Encrypted media is kept in Cloudflare R2 for at most 7 days if not acknowledged; once the recipient confirms receipt, the stored object is deleted. A minimal record (media ID, status, and timestamps, without content) may be kept for up to 14 days from upload." },
          { kind: "paragraph", text: "IP-based rate-limit counters expire within 48 hours." },
          { kind: "paragraph", text: "Your address, public keys, membership record, message requests, and block list are kept while your server-side identity exists." },
          { kind: "paragraph", text: "Report records (reported address, category, report time, and the reporter's address stored only as a keyed one-way hash) are kept to apply these thresholds and keep permanent bans in effect. Records for a temporarily muted address are cleared after the mute expires unless the address is permanently banned. Records for an address that has not reached a threshold are not deleted on a fixed schedule. A permanent ban record is kept indefinitely. Reports are not removed when you delete your account." },
          { kind: "paragraph", text: "App Store and Google Play subscriptions and charges are handled by Apple or Google under their own rules. Deleting local data or your server-side account doesn’t cancel a store subscription; cancel it in your store subscription settings, even after deleting your account or uninstalling the app. Our purchase ledger is deleted with your server-side account. Support messages are kept for as long as needed to resolve the request." },
          { kind: "heading", text: "Your choices" },
          { kind: "paragraph", text: "You can delete your account in the app. By default, this clears data on your device; you can also choose to delete your server-side data, which removes your directory entry, membership, login sessions, devices and push tokens, messages and relationships, requests and blocks, and media and avatar objects. Report records are retained as described above. Where applicable law provides these rights, you may request access to, correction of, or deletion of your personal information, or object to certain processing. Contact us and we may need to verify your identity first." },
          { kind: "heading", text: "Sharing" },
          { kind: "paragraph", text: "We share information with service providers that host, protect, and store the service (Cloudflare, including Cloudflare R2), process payments (Apple App Store and Google Play), and with authorities when required by law. We do not sell personal information." },
          { kind: "heading", text: "Security" },
          { kind: "paragraph", text: "We use encryption in transit, end-to-end encryption for message content and media, and access controls, and we limit data collection to what the service needs. No method of transmission or storage is completely secure." },
          { kind: "heading", text: "Children" },
          { kind: "paragraph", text: "Keel is intended for users aged 17 and older and is not directed to children. We do not knowingly collect personal information from children." },
          { kind: "heading", text: "Demo builds" },
          { kind: "paragraph", text: "A demo build provided for app-store review may include sample, read-only conversations and demo data stored only on the device. Demo mode is visibly labeled, can be reset in the app, and does not add hidden features to release builds." },
          { kind: "heading", text: "Changes" },
          { kind: "paragraph", text: "We may update this policy; the effective date above will change when we do. Please review this page periodically to stay informed of the current version." },
          { kind: "heading", text: "Contact" },
          { kind: "paragraph", text: "Privacy questions: omniwin@dessage.org." },
        ],
      },
      community: {
        title: "Community Guidelines",
        blocks: [
          { kind: "paragraph", text: "No spam, harassment, CSAM or illegal content. End-to-end encryption limits server-side review; address-level reports and blocking are the primary tools. To report, open a chat and choose Report in the conversation menu, or use Report on a message request, then choose a category. Reports act on the sender's address and record only the category, not message content. Keel may automatically mute or permanently ban a reported address at the relay. Blocking hides the conversation from your list and stops notifications. While blocked, messages in either direction can’t be delivered. Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a new request right away." },
        ],
      },
    },
    startupFailed: "Keel couldn’t start. Try again.",
  },
  terms: {
    title: "Updated terms",
    body: "The Terms of Service, Privacy Policy or Community Guidelines changed. Accept the current version to continue.",
    versionAccepted: "Accepted version",
    versionCurrent: "Current version",
    version: (accepted, current) =>
      `Accepted version ${accepted} · current version ${current}`,
    accept: "Accept and continue",
    accepting: "Accepting…",
    acceptFailed: "Couldn’t record your acceptance. Try again.",
    exportDelete: "Export and delete identity",
  },
  lock: {
    title: "Locked",
    timeoutLede: "Locked after inactivity. Enter your password to continue.",
    defaultLede: "Keel is locked. Enter your password to continue.",
    bioInvalidated:
      "Biometric sign-in was reset. Unlock with your password, then re-enable it in Settings.",
    passwordLabel: "Password",
    passwordPlaceholder: "Password",
    unlock: "Unlock",
    unlocking: "Unlocking…",
    usePassword: "Use password",
    biometricPrompting: "Verifying biometrics…",
    retryBiometrics: "Retry biometrics",
    softLede: "Use biometrics to continue.",
    softUnavailable: "Biometrics are not available. Use your password.",
    biometricFailed: "Biometric unlock failed. Use your password.",
    biometricLockout: (seconds) =>
      `Biometrics are locked. Try again in ${seconds}s or use your password.`,
    emptyPassword: "Enter your password.",
    wrongPassword: "Incorrect password.",
    failed: "Something went wrong. Try again.",
    lockFailedTitle: "Couldn’t lock",
    lockFailedLede:
      "Your vault may still be unlocked. Try again before leaving the app.",
  },
  home: {
    lockNow: "Lock now",
    settings: "Settings",
    networkFailed: "Couldn't connect. Check the network and try again.",
  },
  sessionEnded: {
    title: "Signed in elsewhere",
    body: "This address can stay signed in on one device at a time. This device has been signed out. Sign in again here to sign out the other device.",
    help: "If this wasn’t you, signing in again will sign them out.",
    relogin: "Sign in on this device",
    confirmTitle: "Sign in here and sign out the other device?",
    confirmBody:
      "If you continue, the other device will be signed out immediately and this device will resume. If the other device has already signed out, this device resumes directly.",
    confirmVerifyNote: "You’ll verify your password or biometrics to continue.",
    confirm: "Continue",
    cancel: "Cancel",
    verifyTitle: "Verify it’s you",
    verifyBody:
      "Enter your password or use biometrics to sign in here and sign out the other device.",
    unlock: "Unlock and sign in",
    busy: "Signing in…",
    reloginProgress: "Restoring connection, please wait",
    retry: "Try again",
    offline: "Couldn’t connect. Check your network and try again.",
    failed: "Couldn’t sign in. Try again.",
    again:
      "Signed in elsewhere again right after you signed in here. This device won’t retry automatically.",
    expiredTitle: "Session expired",
    expiredBody: "This device has been signed out. Sign in again to continue.",
  },
  network: {
    unreachable: {
      title: "Can't connect",
      body: "Check your connection and try again. If wireless data is turned off for Keel, allow it in Settings.",
      iosFirstUse:
        "On first use, allow Keel to use wireless data in the system prompt.",
      iosPath:
        "Settings → Cellular → Keel → Wireless Data → WLAN & Cellular Data",
      androidPath:
        "Settings → Apps → Keel → Data usage (varies by device)",
    },
    openSettings: "Open Settings",
    retry: "Retry",
    later: "Later",
  },
  chats: {
    title: "Chats",
    loading: "Loading conversations…",
    checking: "Checking for messages…",
    retrying: "Retrying…",
    emptyTitle: "No conversations yet",
    emptyBody:
      "New chats start as a message request. Add someone to start one, or share your address so others can add you.",
    newChat: "New chat",
    myInfo: "My info",
    myInfoDesc:
      "Show your QR code or copy your address so others can add you",
    addSomeone: "Add someone",
    addSomeoneDesc: "Enter an address or scan their QR code",
    requests: "Message requests",
    requestsAria: (count) => `Message requests, ${count} waiting`,
    pending: "Pending",
    noMessages: "No messages yet",
    newMessage: "New message",
    requestExpired: "Request expired",
    unreadAria: (count) => `${count} unread`,
    pin: "Pin",
    unpin: "Unpin",
    markUnread: "Mark as unread",
    markRead: "Mark as read",
    swipeUnreadShort: "Unread",
    swipeReadShort: "Read",
    fold: "Fold",
    unfold: "Unfold",
    delete: "Delete",
    deleteLocalChat: "Delete chat on this device",
    markedUnread: "Marked as unread",
    pinned: "Pinned",
    pinnedAria: "Pinned",
    foldedTitle: "Folded chats",
    foldedState: "Folded",
    foldedCount: (count) => `Folded chats (${count})`,
    foldedUnread: (count) => `${count} unread`,
    foldedExpand: "Show folded chats",
    foldedCollapse: "Hide folded chats",
    foldedNote:
      "Folding doesn’t block them — they can still message you. It only groups the chat locally and doesn’t mute system notifications.",
    actionsHint: "Long-press for actions",
    actionsTitle: "Chat actions",
    cancel: "Cancel",
    deleteTitle: "Delete this chat on this device?",
    deleteBody:
      "Deletes chat history, media, drafts and unsent items on this device only. The other person isn’t affected or notified and the accepted relationship stays. The chat entry is removed from this device until they message you again or you start a chat with their address. This can’t be undone.",
    deleteConfirm: "Delete chat on this device",
    deletedToast: "Deleted",
    actionFailed: "Couldn’t complete. Try again.",
    deleteFailed: "Couldn’t delete. Try again.",
    errorTitle: "Couldn’t load conversations",
    errorNetwork: "Network error. Nothing was marked as read.",
    errorOffline: "Can't connect. Check your connection, then retry.",
    errorGeneric: "Something went wrong. Try again.",
    errorRef: (code) => `Error ref · ${code}`,
    rateLimitTitle: "Too many sign-in attempts",
    rateLimitBody: "Keel limited sign-in attempts from this network. This is temporary.",
    rateLimitWait: (clock) => `Retry is available in ${clock}.`,
    rateLimitRetry: (clock) => `Retry in ${clock}`,
  },
  shareAddress: {
    title: "My info",
    addressLabel: "My Keel address",
    copyAddress: "Copy address",
    lede:
      "Others can scan this QR code or copy your address to send you a message request.",
    save: "Save QR",
    saved: "Saved to Photos",
    saveFailed: "Couldn’t save the QR code.",
  },
  chat: {
    loading: "Loading messages…",
    inputPlaceholder: "Message",
    send: "Send",
    sendToCurrentChat: "Send to current chat",
    cancel: "Cancel",
    pendingNotice:
      "Request sent — waiting for acceptance. They need to accept before you can send more or add photos and voice.",
    newMessages: "New messages",
    pendingPlaceholder: "Waiting for acceptance…",
    blockedNotice: "You blocked this person. Unblock to send messages again immediately.",
    blockedSend: "You’ve been blocked. This message couldn’t be delivered.",
    blockedSendOwn:
      "Not delivered. You blocked this person. Unblock them to send again.",
    expiredRequestNotice: "Request expired. You can send again.",
    notDeliveredNotice: "Not delivered. You can send it again.",
    blockedPlaceholder: "Blocked · Sending unavailable",
    textNearLimit: (limitKib) =>
      `Approaching the ${limitKib} KiB text limit.`,
    textTooLong: (limitKib) =>
      `Message is over the ${limitKib} KiB limit. Shorten it to send.`,
    sendFailed: "Couldn’t send. Try again.",
    sending: "Sending…",
    sent: "Sent",
    delivered: "Delivered",
    failed: "Not delivered",
    expired: "Expired",
    loadFailed: "Couldn’t load messages.",
    loadEarlier: "Load earlier messages",
    loadingEarlier: "Loading earlier messages…",
    retryEarlier: "Couldn’t load earlier messages. Try again.",
    attach: "Attach photo",
    attachLibrary: "Photo library",
    attachCamera: "Take a photo",
    attachLibraryHint: "JPEG, PNG or WebP",
    attachCameraHint: "Camera",
    attachPrivacyNote:
      "Photos up to 10 MB, up to 9 per send. Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.",
    photo: "Photo",
    photoPreview: "Photo preview",
    sendingPhoto: "Sending photo…",
    mediaEncrypting: "Encrypting…",
    mediaUploadedWaiting: "Uploaded, waiting for confirmation",
    mediaUploading: "Uploading…",
    outboxQueued: "Queued",
    outboxSyncing: "Syncing…",
    mediaDownloading: "Downloading…",
    mediaDecrypting: "Decrypting…",
    mediaWriting: "Writing…",
    attachFailed: "Couldn’t attach the photo. Try again.",
    recordVoice: "Hold to record a voice message",
    recordBusy: "Recording isn’t available right now. Try again.",
    recordingReleaseToSend: "Release to send",
    recordingSlideToCancel: "Slide up to cancel · 1:00 max",
    recordingReleaseToCancel: "Release to cancel",
    recordingLimitReached: "1:00 limit reached — sending",
    microphoneDeniedTitle: "Microphone access needed",
    microphoneDeniedBody: "Allow microphone access in Settings to send voice messages.",
    cameraDeniedTitle: "Camera access needed",
    cameraDeniedBody: "Allow camera access in Settings to take a photo to send.",
    openSettings: "Open Settings",
    mediaLoadFailed: "Couldn’t load this photo.",
    mediaUnavailable: "This media is no longer available.",
    voiceLoadFailed: "Couldn’t load this voice message.",
    voicePlaybackFailed: "Couldn’t play this voice message.",
    voiceSendFailed: "Couldn’t send the voice message. Try again.",
    mediaSendFailed: "Couldn’t send the photo. Try again.",
    mediaTooLarge: "This photo is over the 10 MB limit.",
    mediaFormatUnsupported:
      "This format isn’t supported. Use JPEG, PNG or WebP.",
    downloadProgress: (percent) => `Downloading ${percent}…`,
    membersOnlyShort: "Members only",
    play: "Play",
    pause: "Pause",
    buffering: "Buffering…",
    voiceMessage: "Voice message",
    reply: "Reply",
    info: "Info",
    messageDetails: "Message details",
    from: "From",
    sentAt: "Sent at",
    status: "Status",
    receivedByServer: "Received by server",
    received: "Received",
    copyMessage: "Copy message",
    replyUnavailable: "Quoted message unavailable",
    you: "You",
    cancelReply: "Cancel reply",
    voice: "Voice",
    quoteFrom: (name) => `Quoted message from ${name}`,
    quotePhotoPreview: "Preview quoted photo",
    playThroughSpeaker: "Play through speaker",
    playThroughEarpiece: "Play through earpiece",
    playingThroughHeadphones: "Playing through headphones",
    playingThroughBluetooth: "Playing through Bluetooth",
    voiceMutedHint: "Silent mode is on — turn off mute to listen.",
    voiceRouteFailed: "Couldn’t switch audio output.",
    voiceUnplayedAria: "Play, unplayed voice message",
    zoomHint: "Pinch to zoom",
    zoomHintBrowse: "Pinch to zoom · Swipe to browse",
    previousPhoto: "Previous photo",
    nextPhoto: "Next photo",
    viewerPosition: (current, total) => `${current} of ${total}`,
    viewerPrivacyNote:
      "Server copies are deleted 7 days after sending, or sooner once the recipient confirms receipt.",
    voiceAria: (duration) => `Voice message, ${duration}`,
    playbackComingSoon: "Playback coming soon",
    unknownMessage:
      "This message was sent by a newer version of Keel. Update the app to view it.",
    undecodableMessage: "A message could not be displayed.",
    viewContact: "View contact",
    reportConversation: "Report conversation",
    envelope: {
      title: "Encrypted message",
      hint: "Tap to show",
      decrypting: "Decrypting…",
      errorTitle: "Couldn’t show this message",
      errorHint: "Tap to try again",
      unavailable: "This message is no longer available.",
      ariaIncoming: "Encrypted incoming message. Tap to show.",
      ariaOutgoing: "Encrypted outgoing message. Tap to show.",
      ariaBusy: "Decrypting message",
      shownLive: "Message shown.",
      errorLive: "Couldn’t show this message. Tap to try again.",
    },
  },
  media: {
    pick: {
      partial: (total, failed) =>
        `${failed} of ${total} images couldn't be read; the rest were added to the send queue`,
      allFailed: "None of the selected images could be read. Try again.",
      max: "Up to 9 images per send",
    },
    busy: "Media is temporarily unavailable. Try again in a moment.",
  },
  photoPicker: {
    recents: "Recents",
    albums: "Albums",
    switchAlbumAria: "Switch album",
    expandAria: "Full screen",
    viewPhotoAria: "View photo",
    preview: "Preview",
    original: "Original",
    send: "Send",
    sending: "Sending…",
    loading: "Loading photos…",
    empty: "No photos",
    loadFailed: "Couldn't load photos",
    forbiddenTitle: "Photo access needed",
    forbiddenBody:
      "Allow Keel to access your photos in Settings, then come back and try again.",
    selectAria: "Select",
    deselectAria: "Deselect",
    previewPosition: (current, total) => `${current} of ${total}`,
  },
  requests: {
    title: "Message requests",
    loading: "Loading message requests…",
    emptyTitle: "No message requests",
    emptyBody: "New requests will appear here.",
    accept: "Accept",
    acceptBusy: "Accepting…",
    retrying: "Retrying…",
    reject: "Reject",
    block: "Block",
    show: "Show",
    filtered: "Filtered",
    filteredNotice: "Possible spam or harassment. Content hidden by the local filter.",
    newRequest: "New message request",
    rejectTitle: "Reject and block?",
    rejectBody: "They won’t be able to message you. Rejecting blocks them immediately. You can unblock them later in Settings; after unblocking, they can send a request again right away.",
    rejectConfirm: "Reject and block",
    rejectedToast: "Rejected and blocked",
    cancel: "Cancel",
    actionFailed: "Something went wrong. Try again.",
    errorTitle: "Couldn’t load message requests",
    errorNetwork: "Network error. Nothing was changed.",
    errorOffline: "Can't connect. Check your connection, then retry.",
    errorGeneric: "Something went wrong. Try again.",
    errorRef: (code) => `Error ref · ${code}`,
    envelope: {
      aria: "Encrypted message preview. Tap to show.",
    },
  },
  newChat: {
    title: "Add someone",
    addressLabel: "Their Keel address",
    addressPlaceholder: "“Paste to recognize” or enter address",
    messageLabel: "First message",
    messagePlaceholder: "Say hello…",
    next: "Next",
    sendRequest: "Send request",
    requestNote:
      "Your first message is sent as a message request (text only). They need to accept before you can send more or add photos and voice.",
    checking: "Checking address…",
    sending: "Sending…",
    invalidAddress: "That doesn’t look like a Keel address.",
    notFound: "No Keel account at this address.",
    networkError: "Network error. Try again.",
    failed: "Couldn’t send. Try again.",
    blocked: "You’ve been blocked. You can’t send a request to start a conversation.",
    blockedOwn:
      "Not delivered. You blocked this person, so you can’t send a request. Unblock them to send again.",
    hint: "The app never guesses or auto-corrects an address.",
    scan: "Scan QR",
    scanSubtitle: "Scan their QR code card",
    required: "Required",
    toLabel: "To",
    changeAddress: "Change",
    changeAddressAria: "Change address",
    sendHint: "Write a first message to enable Send request.",
    ownAddress:
      "This is your own Keel address. Share it so others can add you.",
    viewMyInfo: "View my info",
    checkFailed: "Couldn’t check this address. Try again.",
  },
  messageLink: {
    addressTitle: "Keel address",
    ownAddressNote: "This is your address.",
    sendMessage: "Send message",
    linkTitle: "Open link?",
    hostLabel: "Host",
    urlLabel: "URL",
    open: "Open",
    copyLink: "Copy link",
    linkCopied: "Link copied.",
    copyLinkFailed: "Couldn’t copy this link.",
    openFailed: "Couldn’t open this link. Copy it instead.",
  },
  scan: {
    title: "Scan QR code",
    hint: "Point at the address QR code",
    manual: "Enter the address manually",
    torchOn: "Turn on the flashlight",
    torchOff: "Turn off the flashlight",
    deniedTitle: "Camera access is off",
    deniedBody:
      "Keel needs the camera to scan QR codes. The picture is read on this device and never saved or uploaded.",
    restrictedTitle: "Camera access is restricted",
    restrictedBody:
      "If this is a device restriction, adjust it in device management or parental controls.",
    openSettings: "Open Settings",
    unavailableTitle: "Camera unavailable",
    unavailableBody:
      "This device has no usable camera. Enter the address instead.",
    startFailedTitle: "Couldn’t start the camera",
    startFailedBody: "The camera may be in use by another app. Try again.",
    readFailedTitle: "Couldn’t check camera access",
    readFailedBody: "Try again, or enter the address instead.",
    retry: "Try again",
    notKeel: "That’s not a Keel address",
    badChecksum: "That address didn’t verify. Scan it again.",
    ownAddress: "That’s your own address",
    multiple: "More than one code in view. Scan them one at a time.",
    success: "Address recognized",
  },
  blocked: {
    loading: "Loading blocked accounts…",
    emptyTitle: "No blocked accounts",
    emptyBody: "Blocked addresses appear here.",
    block: "Block",
    blocking: "Blocking…",
    blockFailed: "Couldn’t block. Try again.",
    blockConfirmTitle: "Block this person?",
    blockConfirmHide: "The chat is hidden from your list.",
    blockConfirmPush: "You won’t get notifications from them.",
    blockConfirmSend: "While blocked, neither of you can send messages to the other.",
    blockConfirmUndo: "You can unblock later in Settings. Unblocking takes effect immediately.",
    blockedToast: "Blocked. Neither of you can message the other.",
    unblock: "Unblock",
    unblocking: "Unblocking…",
    note: "Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a request again right away.",
    unblocked: "Unblocked. Effective immediately.",
    actionFailed: "Couldn’t unblock. Try again.",
    errorTitle: "Couldn’t load blocked accounts",
    errorNetwork: "Network error. Nothing was changed.",
    errorGeneric: "Something went wrong. Try again.",
    errorRef: (code) => `Error ref · ${code}`,
  },
  demo: {
    badge: "Demo",
    localOnly: "Demo data, local only",
    chatNotice: "Demo data — local only. Nothing here is sent.",
    settingsRow: "Demo mode",
    title: "Demo mode",
    explain:
      "This build shows sample chats, requests and blocked accounts. Everything stays on this device: no message is sent and no server is contacted.",
    restart: "Restart demo",
    restartHint:
      "Erases the local vault and clears the sample demo data, then returns to onboarding. The consent record is kept.",
    reset: "Reset demo data",
    resetDone: "Demo data reset.",
    requestPreview: "Hi! Are we still on for coffee tomorrow?",
    spamPreview: "Claim your free gift card at bit.ly/demo-claim",
    reportedTag: "Reported",
    incoming: [
      "Hey, this is the demo conversation.",
      "Try the request and blocked lists too.",
    ],
    outgoing: ["Got it — everything here is local."],
  },
  report: {
    title: "Report",
    close: "Close",
    alsoBlock: "Also block this person",
    cancel: "Cancel",
    lede:
      "Keel can’t read your messages. A report targets this address; the category is recorded with it.",
    categoryHint: "Choosing a category submits immediately.",
    submitting: "Sending report…",
    categories: {
      spam: "Spam",
      harassment: "Harassment",
      csam: "Child sexual abuse material",
      other: "Something else",
    },
    receiptTitle: "Report received",
    receiptIdLabel: "Report ID",
    receiptTimeLabel: "Received at",
    receiptDone: "Done",
    receiptNote: "Reports go to the relay’s automated checks and are handled without individual review. We don’t promise a personal outcome.",
    blockFailedNote: "The report was submitted, but blocking failed.",
    errorNetwork: "Network error. The report wasn’t sent.",
    errorInvalid: "That report couldn’t be sent.",
    errorRateLimited: "Too many reports. Wait before trying again.",
    rateLimitWait: (clock) => `You can try again in ${clock}.`,
    errorGeneric: "The report didn’t go through.",
    retryHint: "Choose a category to try again.",
    targetLine: (label) => `Target: ${label}`,
    messageMenuTitle: "Message",
    headerMenuTitle: "Conversation",
    copy: "Copy",
    report: "Report",
    copyFailed: "Couldn’t copy this message.",
    messageCopied: "Message copied.",
    copyImage: "Copy image",
    imageCopied: "Image copied.",
    imageCopyFailed: "Couldn’t copy this image.",
  },
  profile: {
    contactTitle: "Contact",
    loading: "Loading profile…",
    loadFailed: "Couldn’t load your profile.",
    avatar: "Avatar",
    pickerTitle: "Choose an avatar",
    pickerHint: "Nickname and avatar travel with your messages.",
    emoji: "Emoji",
    scenery: "Scenery",
    reroll: "Shuffle",
    done: "Done",
    nicknamePlaceholder: "Nickname",
    nicknameCount: (count) => `${count}/24`,
    nicknameEmpty: "Enter a nickname.",
    nicknameTooLong: "Use 24 characters or fewer.",
    nicknameInvalid: "Remove invisible characters.",
    addressLabel: "Address",
    copyAddress: "Copy address",
    addressCopied: "Address copied.",
    copyFailed: "Couldn’t copy the address.",
    noteLabel: "Note",
    notePlaceholder: "Add a note",
    noteSaved: "Note saved.",
    noteUnset: "No note",
    noteHint:
      "Up to 64 characters, only you can see it. Leave it empty to remove it.",
    noteCount: (count) => `${count}/64`,
    noteTooLong: "Use 64 characters or fewer.",
    noteInvalid: "Remove invisible characters.",
    save: "Save",
    saveFailed: "Couldn’t save. Try again.",
    cancel: "Cancel",
    edit: "Edit",
  },
  account: {
    title: "Account",
    addressGroup: "Address",
    qrTitle: "Your address",
    changeAvatar: "Change avatar",
    changeNickname: "Change nickname",
    showQr: "Show QR",
    qrHint: "Let them scan this code, or copy the address",
    exportMnemonic: "Export recovery phrase",
    requiresPassword: "Requires password",
    dangerZone: "Danger zone",
    logoutKeeps: "Keeps chats",
    deleteEntry: "Delete account",
    deleteTitle: "Delete account",
    consequences: [
      "Keys, wallet, chats and local data on this device will be deleted.",
      "This can’t be undone. The only way back is importing your recovery phrase.",
    ],
    consequenceSubscription:
      "Deleting won’t cancel store auto-renewal; cancel it in the App Store or Google Play.",
    consequenceServer: [
      "The server account, membership and subscription binding will be deleted.",
      "Keys, wallet, chats and local data on this device will also be deleted and can’t be restored.",
    ],
    subWarningTitle: "Deleting won’t cancel auto-renewal",
    subWarningBody: (store) =>
      `Your membership renews through ${store}; deleting your account or local data won’t stop the charges.`,
    subWarningNote: "Cancel it in the store to confirm; Keel can’t cancel it for you.",
    subManage: "Manage subscription",
    subManageFailed:
      "Couldn’t open store subscription settings. Cancel manually in the App Store or Google Play.",
    subStoreGuide:
      "Cancel on iPhone in Settings → your Apple ID → Subscriptions (or App Store → account icon → Subscriptions) or in Google Play → Payments & subscriptions → Subscriptions.",
    subAfterDelete:
      "Even after deleting your account or uninstalling the app, you can still cancel Keel in your store subscription settings: on iOS, Settings → your Apple ID → Subscriptions (or App Store → account icon → Subscriptions); on Android, Google Play → Payments & subscriptions → Subscriptions.",
    cancelSubPromptTitle: "Manage your subscription first?",
    cancelSubPromptBody:
      "Deleting your account won’t cancel auto-renewal. You can manage or cancel it in the system subscription settings first.",
    cancelSubPromptIos:
      "iOS: on iPhone, Settings → your Apple ID → Subscriptions (or App Store → account icon → Subscriptions) → Keel → Cancel Subscription",
    cancelSubPromptAndroid:
      "Android: Google Play → Payments & subscriptions → Subscriptions → cancel",
    cancelSubPromptStillAvailable:
      "Even after your account is fully deleted or Keel is uninstalled, you can still cancel via the system settings above; Keel can’t cancel for you and isn’t told automatically when you cancel.",
    cancelSubPromptNow: "Manage subscription",
    cancelSubPromptLater: "Not now",
    cancelSubPromptOpening: "Opening…",
    cancelSubPromptOpenFailed:
      "Couldn’t open subscription settings. Cancel in your system settings.",
    cancelSubPromptRetry: "Try again",
    cancelSubPromptUnavailable:
      "Subscription settings can’t be opened on this device. Cancel in your system settings.",
    cancelSubPromptOffline:
      "You’re offline and subscription settings can’t be opened.",
    passwordLabel: "Password",
    passwordPlaceholder: "Password",
    wrongPassword: "Incorrect password.",
    understandLocal:
      "I understand local data can’t be restored and auto-renewal isn’t cancelled.",
    understandServer:
      "I understand server account deletion can’t be undone and doesn’t cancel auto-renewal.",
    choiceLegend: "What to delete",
    choiceLocal: "Delete from this device only",
    choiceLocalNote: "Keeps your server account and membership",
    choiceServer: "Also delete my server account",
    choiceServerNote:
      "Includes membership and subscription binding; prompts to manage subscription first",
    offlineNote: "Offline — only local deletion is available.",
    offlineServerChoiceNote:
      "Offline — reconnect to delete the server account.",
    stepScope: "Choose what to delete",
    stepVerify: "Enter password",
    stepReview: "Review before deleting",
    stepProgress: (current, total) => `Step ${current} of ${total}`,
    next: "Next",
    previous: "Back",
    required: "Required",
    passwordHint: "Enter your password to continue.",
    needAgree: "Check “I understand” to continue.",
    deleteLocal: "Delete local data",
    deleteEverywhere: "Delete account",
    confirmTitle: "Delete this account?",
    confirmTitleLocal: "Delete local data?",
    confirmBody: (server) =>
      server
        ? "The server account, membership and subscription binding will be permanently deleted. Deletion starts immediately and you can’t go back."
        : "Local data will be erased now and can’t be restored. The server account and membership stay.",
    confirmDeleteAnyway: "Delete anyway",
    confirm: "Delete",
    cancel: "Cancel",
    progressServerTitle: "Deleting server data…",
    progressServerBody:
      "Waiting for the server to confirm deletion. Keep the app open on this screen; you can’t go back, sign in, restore purchases or subscribe again while deletion is in progress.",
    progressLocalTitle: "Erasing local data…",
    progressLocalOnlyTitle: "Deleting from this device only…",
    progressLocalOnlyBody:
      "Erasing local data on this device now. This deletion is local-only and doesn’t touch server data: the server account and membership stay, and auto-renewal isn’t cancelled.",
    progressSubscriptionNote:
      "Any uncancelled auto-renewal keeps charging; cancel it in the store.",
    progressNote:
      "Keep the app open on this screen until deletion finishes. You can’t go back, sign in, restore purchases or subscribe again while deletion is in progress. Any uncancelled auto-renewal keeps charging; cancel it in the store.",
    deleteErrorTitle: "Deletion hasn’t finished",
    deleteErrorBody:
      "Deletion hasn’t finished yet. Try again to check the deletion status.",
    deleteErrorOffline:
      "You’re offline. Couldn’t confirm the deletion status. Reconnect and try again to check the status.",
    deleteErrorTimeout:
      "Timed out checking the deletion status. Deletion may still be in progress. Try again to check the status.",
    deleteErrorRetry: "Try again",
    deleteErrorRetrying: "Retrying…",
    doneLocal:
      "Local data erased; the server account and membership stay. If a subscription is still active, cancel it in the store.",
    errorNetwork: "Network error. Nothing was erased. Try again.",
    errorInvalid: "That password can’t be used here.",
    errorGeneric: "Deletion didn’t start.",
    retryHint: "Enter your password and try again.",
  },
  exportSecret: {
    intro: [
      "Anyone who gets this can control your identity and wallet.",
      "Keel never uploads it and never copies it automatically.",
      "Closing, leaving, or locking the app clears it from the screen.",
    ],
    beginFailed: "Couldn’t start the protected export. Try again.",
    passwordTitle: "Enter password",
    passwordMnemonic: "Exporting your recovery phrase.",
    wrongPassword: "Incorrect password.",
    failed: "Couldn’t export. Try again.",
    exportAction: "Export",
    warningBar: "Don’t screenshot. Don’t send this to anyone.",
    warningRisk: "Anyone with this can control your identity and wallet.",
    autoHideIn: (seconds) => `Hides in ${seconds}s`,
    autoHideImmediate:
      "Going back, leaving, locking, or switching apps clears this page immediately",
    copyHintMnemonic:
      "Copies words only, without numbers. Don’t paste into chats, email, or notes.",
    wordLabel: (position, word) => `Word ${position}: ${word}`,
    copy: "Copy",
    copiedWarning: "Copied. Don’t paste it into chats, email, or notes.",
    copyFailed: "Couldn’t copy. Use Copy again.",
    done: "Done & clear",
    backAndClear: "Back and clear",
  },
  settings: {
    title: "Settings",
    groups: {
      general: "General",
      security: "Security",
      membership: "Membership",
      help: "Help & legal",
      about: "About",
    },
    rows: {
      membership: "Membership",
      support: "Support",
      reportAbuse: "Report abuse",
      about: "About Keel",
      communityReporting: "Community guidelines & reporting",
      terms: "Terms of Service",
      privacy: "Privacy Policy",
      licenses: "Licenses",
      productBoundary: "What Keel is",
    },
    docs: {
      licenses: {
        title: "Licenses",
        blocks: [
          { kind: "paragraph", text: "Keel includes open-source components. Preset avatar artwork uses Microsoft Fluent Emoji (3D), © Microsoft Corporation, licensed under the MIT License. MIT License: Copyright (c) Microsoft Corporation. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. Scenery avatars are CC0-1.0 photographs from Openverse and need no attribution. A full dependency notice list will be published with the release build." },
        ],
      },
      productBoundary: {
        title: "What Keel is",
        blocks: [
          { kind: "paragraph", text: "Keel is an identity wallet and private messenger: it generates and stores your identity and messaging keys on your device. It does not hold, custody, or manage any assets, and it is not a bank or a custodian. Keel does not provide payments, transfers, gas sponsorship, token issuance, exchange, fiat on/off-ramps, lending, staking, delegated signing, or any on-chain transaction entry point. Membership billing for the messaging service is not a crypto-asset payment." },
        ],
      },
      communityReporting: {
        title: "Community guidelines & reporting",
        blocks: [
          { kind: "paragraph", text: "No spam, harassment, CSAM or illegal content. End-to-end encryption limits server-side review; address-level reports and blocking are the primary tools. To report, open a chat and choose Report in the conversation menu, or use Report on a message request, then choose a category. Reports act on the sender's address and record only the category, not message content. Keel may automatically mute or permanently ban a reported address at the relay. Blocking hides the conversation from your list and stops notifications. While blocked, messages in either direction can’t be delivered. Unblocking takes effect immediately: accepted conversations resume, and people who weren’t accepted can send a new request right away." },
        ],
      },
    },
    aboutPage: {
      version: "Version",
      legal: "Legal",
      product: "Product",
    },
    linkUnavailable: "This link can't open in the app. Copy it instead.",
    account: {
      you: "You",
      free: "Free",
      plus: "Plus",
      lockNow: "Lock now",
      lockFailed: "Couldn’t lock. Try again.",
      lockStuckTitle: "Keel is still unlocked",
      lockStuckBody:
        "Locking failed. Your vault may still be unlocked. Try again before leaving the app.",
      lockStuckRetry: "Try again",
    },
    securityGroups: {
      lock: "Lock",
    },
    appearance: {
      title: "Appearance",
      system: "System",
      light: "Light",
      dark: "Dark",
    },
    lockPassword: "Lock & password",
    autoLock: {
      title: "Auto-lock",
      hint: "After this long in the background, Keel locks and asks for your password. It can’t be turned off.",
      changed:
        "Auto-lock updated. It applies the next time the app goes to the background.",
      describe: (minutes) =>
        minutes === 15
          ? "Locks sooner. Best on shared devices."
          : minutes === 240
            ? "Fewer password unlocks. Best on devices only you use."
            : "Default.",
    },
    autoLockValue: (minutes) =>
      minutes === 15
        ? "15 minutes"
        : minutes === 60
          ? "1 hour"
          : minutes === 240
            ? "4 hours"
            : `${minutes} minutes`,
    autoDecrypt: {
      label: "Auto-decrypt messages",
      desc: "When off, messages stay sealed until you tap them. Opened messages stay visible until Keel locks or restarts.",
      readFailed: "Couldn’t read this setting. Messages stay sealed for now.",
      saveFailed: "Couldn’t save. Try again.",
    },
    disappearing: {
      title: "Disappearing messages",
      loading: "Loading…",
      off: "Off",
      nextSignIn: "Next sign-in",
      day1: "1 day",
      days3: "3 days",
      days7: "7 days",
      note: "Off does not clear messages. 1, 3, or 7 days automatically clears messages when they expire. Applies to messages you send in all chats after you change this setting. Not per contact; already sent messages are not changed.",
      nextSignInNote:
        "Next sign-in: each time you open the app or sign in again and unlock, all message content on this device (including photos and voice messages) is cleared. Your conversation list stays. Only this device is cleared; the other person is not affected. Messages from this session are cleared at your next sign-in.",
      readFailed:
        "Couldn’t read the current setting. Choose an option to set it.",
    },
    address: {
      title: "My address",
      copy: "Copy",
      copied: "Copied",
      copyFailed: "Couldn't copy. Select the text manually.",
    },
    passwordPrompt: "Enter your password to change biometric unlock.",
    passwordLabel: "Password",
    passwordPlaceholder: "Password",
    save: "Save",
    cancel: "Cancel",
    wrongPassword: "Incorrect password.",
    actionFailed: "Something went wrong. Try again.",
    biometricsHint:
      "Soft lock uses biometrics; if biometrics are off, the app stays unlocked when backgrounded. If biometrics change on this device, the app asks for your password.",
    biometry: "Biometrics",
    biometryIos: "Face ID",
    biometryTouchId: "Touch ID",
    biometryAndroid: "Fingerprint",
    biometryMacos: "Touch ID",
    biometryWindows: "Windows Hello",
    biometryUnavailable: "Not available on this device",
    biometryNotEnrolled: "Not set up",
    biometricConfirmTitle: (name, on) =>
      `${on ? "Turn on" : "Turn off"} ${name}?`,
    biometricTurnOn: "Turn on",
    biometricTurnOff: "Turn off",
    changePassword: "Change password",
    currentPasswordLabel: "Current password",
    newPasswordLabel: "New password",
    confirmPasswordLabel: "Confirm new password",
    duressPassword: "Self-destruct password",
    duressOn: "On",
    duressOff: "Off",
    duressLabel: "Self-destruct password",
    duressConfirmLabel: "Confirm self-destruct password",
    duressEnableNote:
      "Entering the self-destruct password on the unlock screen silently erases this device’s vault. It can’t be undone — you can only rebuild it from your recovery phrase.",
    duressDisableNote:
      "Once disabled, the self-destruct password stops working.",
    duressConfirmOn: "Turn on self-destruct password?",
    duressConfirmOff: "Turn off self-destruct password?",
    duressTurnOn: "Turn on",
    duressTurnOff: "Turn off",
    blockedAccounts: "Blocked accounts",
    logout: "Log out",
    logoutConfirmTitle: "Log out?",
    logoutConfirmBody:
      "Your refresh token is removed from this device. Chats stored here stay; you can sign in again later. Your account, membership and subscription aren’t affected.",
    logoutConfirm: "Log out",
    logoutFailed: "Couldn’t log out. Try again.",
    invalidPassword: "The password doesn’t meet the requirements.",
    passwordMismatch: "The passwords don’t match.",
    passwordHint: "At least 8 characters.",
    passwordTooShort: "Use at least 8 characters.",
    passwordRejected: "Choose a different password.",
    passwordChanged: "Password changed.",
    duressSameAsPassword:
      "The self-destruct password must be different from your password.",
    saved: "Saved.",
    permissions: "App permissions",
    permissionDenied: "Denied",
    permissionRestricted: "Restricted",
    permissionOpenSettings: "Open Settings",
    permissionReadFailed: "Couldn’t read permission status.",
    storage: {
      title: "Storage & data",
      cache: "Cache",
      viewCache: "View cache",
      thumbnails: "Thumbnails",
      logs: "Logs",
      orphanTemp: "Other temporary files",
      other: "Other",
      userData: "Your data",
      database: "Message database",
      databaseNote: "Includes database overhead",
      mediaStore: "Media storage",
      mediaStoreNote: "Encrypted media you sent and received",
      drafts: "Drafts (don’t survive restarts)",
      draftsNote:
        "Drafts left by a previous session are cleared at next launch",
      autoCleanup: "Automatic cleanup",
      daily: "Daily",
      weekly: "Weekly",
      monthly: "Monthly",
      clear: "Clear cache",
      clearing: "Clearing…",
      confirm: "Clear",
      confirmTitle: "Clear cache?",
      confirmBody:
        "This removes regenerable temporary files (decrypted view copies, thumbnails, logs, orphaned temp files); messages and received media are kept. Drafts in use are never removed; drafts left by a previous session are cleared at next launch.",
      freed: (size) => `Freed ${size}`,
      partial: (size) =>
        `Freed ${size}; some cache couldn’t be cleared. Try again later.`,
      skipped: (count) => `${count} files are in use and were kept`,
      failed: "Couldn’t clear the cache. Try again.",
      cacheNote: "Only rebuildable files. Messages, media and keys stay.",
      approx: (size) => `about ${size}`,
      statsUnavailable: "Couldn’t read cache stats.",
    },
  },
};

const zhHans: Strings = {
  brand: "Keel",
  back: "返回",
  close: "关闭",
  continue: "继续",
  retry: "重试",
  showPassword: "显示密码",
  hidePassword: "隐藏密码",
  connection: {
    offline: "无法连接网络，下拉重连",
    offlineTerminal: "无法连接网络",
    reconnecting: "正在重连…",
    pullHint: "下拉重连",
    releaseHint: "松开重连",
  },
  pushPrompt: {
    strongTitle: "开启通知，第一时间知道有新消息",
    strongBody:
      "Keel 只提示你收到新消息，不会显示消息内容或发送者；你可以随时在设置里关闭通知",
    strongPrimary: "开启通知",
    strongSecondary: "暂不开启",
    enableFailed: "无法开启通知，请重试。",
    weakTitleUndetermined: "开启通知，第一时间知道有新消息",
    weakBodyUndetermined: "收到新消息时提醒你，不显示消息内容或发送者。",
    weakTitleDenied: "通知未开启",
    weakBodyDenied: "通知未开启，前往系统设置允许通知",
    weakEnable: "开启通知",
    weakRetry: "重试",
    weakOpenSettings: "前往设置",
    weakDismiss: "忽略",
    weakEnableFailed: "无法开启通知，请重试。",
  },
  permission: {
    notifications: "新消息通知",
    notificationsOn: "已开启",
    notificationsOff: "未开启",
    network: {
      title: "网络",
      openSettings: "前往设置",
      pathIos: "在 设置 → 蜂窝网络 → Keel → 无线数据 中调整",
      pathAndroid: "在系统应用设置或流量使用中调整（因机型而异）",
    },
    microphone: "录音与麦克风",
    camera: "相机",
    faceId: "Face ID",
    action: {
      manage: "管理",
    },
    banner: {
      updated: (name) => `权限已更新：${name}已允许。`,
      returnedAllowed: (name) =>
        `已从系统设置返回并重检：${name}已允许。`,
      returnedStillOff: (name) =>
        `已从系统设置返回并重检：${name}仍未允许。`,
      notAllowed: (name) =>
        `未允许${name}。可再次点按前往系统设置。`,
      cancelled: "已取消，权限状态未变化。",
      requesting: "正在请求系统权限…",
      d31Requesting: "正在请求通知权限…",
      openingSettings: "正在打开系统设置对应页面…",
      openingNotificationSettings: "正在打开系统通知设置页…",
    },
  },
  permissionSetup: {
    checkingNetwork: "正在检查网络连接",
    checkingNetworkHint: "如果系统询问，请选择允许。",
    checkingNetworkAgain: "正在确认网络连接",
    networkTitle: "开启网络访问",
    networkBody:
      "Keel 需要联网来收发消息和同步。请允许 Keel 使用无线数据，然后返回重试。",
    iosPath: "设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络",
    androidPath: "设置 → 应用 → Keel → 流量使用（因机型而异）",
    openSettings: "前往设置",
    retry: "重试",
    later: "稍后",
    stillOffline: "仍无法连接网络",
  },
  stepOf: (step, total) => `${step} / ${total}`,
  tabs: {
    label: "导航",
    chats: "聊天",
    settings: "设置",
    chatsUnread: (count) => `聊天，${count} 条未读`,
    exitHint: "再按一次返回退出",
  },
  onboarding: {
    title: "创建或导入",
    lede: "你的身份将在此设备上创建。",
    create: {
      title: "创建新身份",
      body: "你会记下 12 个词，然后设置密码。",
    },
    importChoice: {
      title: "导入恢复短语",
      body: "用恢复短语恢复已有地址。",
    },
    gateHint: "请先接受下方条款再继续。",
    dataNote:
      "Keel 会将你的聊天地址、昵称、头像和消息元数据发送到自有中继，用于投递消息和通知。允许通知后，你的推送令牌与平台会发送到我们的自有中继，仅用于通过 Apple Push Notification service（iOS）或 Google Firebase Cloud Messaging（Android）投递通用提醒。加密消息在 7 天后或送达时删除。在你继续之前不会发送任何内容。",
    consent: {
      acceptLabel: "接受条款",
      before: "我接受",
      terms: "《服务条款》",
      between1: "、",
      privacy: "《隐私政策》",
      between2: "和",
      community: "《社区准则》",
      after: "。",
      acceptFailed: "无法记录你的接受，请重试。",
    },
    age: "你必须年满 17 岁。",
    termsGate: {
      title: "接受条款？",
      body: "要创建或导入身份，你需要接受《服务条款》、《隐私政策》和《社区准则》。",
      confirm: "同意并继续",
      cancel: "暂不",
    },
    mnemonic: {
      title: "你的恢复短语",
      lede: "写下这 12 个词，切勿分享。",
      copy: "复制",
      copyHint:
        "已复制。请勿粘贴到聊天、邮件或云笔记；剪贴板内容可能被其他应用读取。",
      copyFailed: "无法复制，请手动抄写。",
      written: "我已写下",
    },
    confirm: {
      title: "确认 3 个词",
      lede: "在每个位置选出正确的词。",
      word: (position) => `第 ${position} 个词`,
      wrong: (position) => `第 ${position} 个词不正确，请重试。`,
      incomplete: "请确认全部 3 个词。",
    },
    importStep: {
      title: "导入恢复短语",
      lede: "粘贴或输入你的恢复短语。",
      label: "恢复短语",
      placeholder: "abandon ability able …",
      wordsHelperEmpty: "12、15、18、21 或 24 个词",
      wordsHelperValid: (count) => `${count} 个词 ✓`,
      wordsHelperInvalid: (count) =>
        `${count} 个词 · 12、15、18、21 或 24`,
      emptyError: "请输入恢复短语。",
      countError: (count) =>
        `你输入了 ${count} 个词。请使用 12、15、18、21 或 24 个词。`,
      privacyNote: "恢复短语只保存在此设备上。",
      invalidPhrase: "恢复短语无效，请检查单词拼写和顺序。",
      wordList: "有词不在恢复短语词表中，请检查拼写。",
      wordListPositions: (positions) => {
        const list =
          positions.length === 1
            ? `第 ${positions[0]} 个词`
            : `第 ${positions.join("、")} 个词`;
        return `有词不在恢复短语词表中（${list}），请检查拼写。`;
      },
      checksum: "恢复短语校验失败，请检查单词顺序。",
    },
    previewFailed: "无法显示恢复短语，请重试。",
    password: {
      title: "设置本地密码",
      lede: (min) => `至少 ${min} 个字符。服务器永远看不到它。`,
      label: "密码",
      confirmLabel: "确认密码",
      tooShort: (min) => `请至少使用 ${min} 个字符。`,
      mismatch: "两次输入的密码不一致。",
      failed: "出了点问题，请重试。",
    },
    done: {
      title: "设置昵称",
      nameLabel: "你的名字（必填）",
      namePlaceholder: "你的名字",
      nameHint: "你的联系人会看到这个名字。",
      nameTooLong: "昵称不能超过 24 个字符。",
      nameEmptyHint: "输入名字后可继续。",
      avatarNote: "头像之后可在设置里更换。",
      addressLabel: "你的地址",
      start: "开始",
    },
    notice: {
      title: "开始前，请了解这 4 件事",
      lede: "Keel 和常见的聊天软件不太一样。请花一点时间读完这 4 点。",
      ack: "我已阅读并了解以上 4 点",
      hint: "接下来，Keel 会联网并请求通知权限，用于收发消息和提醒。",
      cta: "我已了解，开始使用",
      next: "下一步",
      scrollCue: "向下滚动查看全部 4 条 ↓",
      items: {
        key: {
          title: "密钥只在你手里",
          body: "Keel 的消息是端到端加密的。恢复短语（相当于你的私钥）由你自己保管；一旦丢失，我们也无法帮你找回。",
        },
        receipt: {
          title: "收到即删，换设备不同步",
          body: "对方设备确认收到后，服务器会立即删除消息内容，不保存已收到的消息。换设备或重新导入账号后，不会同步历史聊天记录。",
        },
        expiry: {
          title: "7 天未接收，消息会被删除",
          body: "超过 7 天没有被接收的消息，服务器会删除，接收方再也收不到。开启通知，可提醒你及时接收。",
        },
        duress: {
          title: "自毁密码清空本机 Keel 数据",
          body: "设置自毁密码后，在解锁界面输入它会静默清除本机全部 Keel 数据，包括本机账号，且无法撤销；之后需用恢复短语重新导入账号。",
        },
      },
    },
    docs: {
      terms: {
        title: "服务条款",
        meta: "生效日期：2026 年 12 月 25 日",
        blocks: [
          { kind: "paragraph", text: "本条款适用于你使用 OmniWin Technologies LLC（“OmniWin”“我们”）的产品 Keel。使用 Keel 即表示你同意本条款；如不同意，请勿使用本应用。" },
          { kind: "heading", text: "服务说明" },
          { kind: "paragraph", text: "Keel 是一款端到端加密的即时通讯应用，不使用手机号或邮箱；你的地址由设备本地生成的密钥派生。没有单独的账户注册流程：地址即身份。消息与媒体在你的设备上加密，只在接收方设备上解密。你需要自行保管设备、密码与助记词；一旦丢失，我们无法恢复你的密钥或消息。" },
          { kind: "heading", text: "演示版本" },
          { kind: "paragraph", text: "供应用商店审核使用的演示版本可能包含示例只读会话与仅存放在设备上的演示数据。演示模式有明确标识，可在应用内重置。它不会给正式版本增加隐藏功能，真实消息仍通过生产服务收发。" },
          { kind: "heading", text: "账户与可接受使用" },
          { kind: "paragraph", text: "你对自己地址下的活动负责。不得违法使用 Keel、干扰其运行、尝试未经授权的访问，或滥用其他用户与系统。不得发送或传播儿童性虐待材料。对违规行为，我们可禁言或永久封禁地址，包括依据其他用户的举报。" },
          { kind: "paragraph", text: "陌生人发来的第一条消息会进入请求，等待你接受或拒绝。你可以在应用内拉黑地址并举报滥用；举报按地址处理，可能触发对被举报地址的自动限制。" },
          { kind: "heading", text: "免费服务与会员" },
          { kind: "paragraph", text: "发送文字消息免费，接收消息始终不受限制。会员可发送图片与语音消息，以及我们后续提供的其他非文字类型。会员为自动续订订阅：季度（90 天）$105.99，年度（365 天）$359.99。每个周期结束时自动续订并按当期价格扣款，除非你在当前周期结束前取消。iOS 购买通过 App Store 结算，Android 通过 Google Play 结算；网页与桌面端不提供购买入口。" },
          { kind: "paragraph", text: "价格与功能以结账页面为准，可能另需缴纳税费。会员状态绑定你的地址。你可以随时在 App 内点“管理订阅”取消，或在商店订阅设置中取消：iOS 打开“设置 → Apple ID → 订阅”（或 App Store → 账户 → 订阅）；Android 打开 Google Play →“付款和订阅 → 订阅”。取消后当前已付费周期内的权益保留至到期，不再续订和扣款。会员到期后，历史消息保留，仍可发送文字消息；再次订阅前不能发送非文字消息。你的地址只能通过助记词恢复，请妥善保管：一旦丢失助记词，剩余会员时长无法转移到其他地址，但订阅仍可在 App Store 或 Google Play 中取消。" },
          { kind: "heading", text: "你的内容" },
          { kind: "paragraph", text: "你对自己发送的消息与在设备上设置的资料负责。你选择的昵称随加密消息信封传输，只有对方收到你的消息后才能看到；服务器不会以可读形式存储或记录昵称。头像从应用内置的预置素材中选择，不支持上传，因此头像不属于用户内容。你授予我们为运行服务所必需的有限权限，以传输与暂存密文。" },
          { kind: "heading", text: "账号删除" },
          { kind: "paragraph", text: "你可以在应用内删除账号。默认只清除设备上的数据；联网时，你也可以选择同时删除服务端账号，这会移除目录登记、会员、登录会话、设备与推送令牌、消息与关系、请求与拉黑、媒体与头像对象。删除服务端数据后不可恢复：即使你保留助记词，历史消息与关系也无法恢复。举报记录按《隐私政策》所述保留。删除账号不会取消 App Store 或 Google Play 的自动续订订阅；请另行在商店中取消。即使删除本机与服务端账号或卸载应用，你仍可在系统订阅设置中取消该订阅。删除服务端账号后，会员权益、交易记录与订阅绑定将一并删除且无法恢复；如需再次订阅，请先在商店取消当前订阅。选择同时删除服务端账号时，将先删除服务端数据，服务器确认删除完成后再擦除此设备上的数据；删除期间请保持应用打开，不能返回、重新登录、恢复购买或再次订阅。" },
          { kind: "heading", text: "可用性与变更" },
          { kind: "paragraph", text: "我们可能更新、调整或停止部分功能。未送达的密文与媒体 7 天后过期；已送达的密文与媒体在接收方设备确认后从服务器删除。" },
          { kind: "heading", text: "退款" },
          { kind: "paragraph", text: "请参阅退款政策。通过 App Store 的购买由 Apple 按其规则退款，通过 Google Play 的购买由 Google 按其规则退款。" },
          { kind: "heading", text: "免责声明" },
          { kind: "paragraph", text: "在法律允许的范围内，本服务按“现状”提供，不作适销性、特定用途适用性或非侵权的保证。" },
          { kind: "heading", text: "责任限制" },
          { kind: "paragraph", text: "在法律允许的范围内，OmniWin 不对因使用本服务产生的间接、附带或后果性损害，或利润、数据损失承担责任。" },
          { kind: "heading", text: "适用法律" },
          { kind: "paragraph", text: "本条款受美国怀俄明州法律管辖，不适用冲突法规则。你居住地的强制性消费者保护不受影响。" },
          { kind: "heading", text: "条款变更" },
          { kind: "paragraph", text: "我们可能更新本条款，更新时会修改上方的生效日期。对于重大变更，我们可能要求你重新接受修订后的条款后才能继续使用。更新后继续使用即表示接受修订后的条款。" },
          { kind: "heading", text: "联系我们" },
          { kind: "paragraph", text: "与本条款相关的问题请联系：omniwin@dessage.org。" },
        ],
      },
      privacy: {
        title: "隐私政策",
        meta: "生效日期：2026 年 12 月 25 日",
        blocks: [
          { kind: "paragraph", text: "Keel 是 OmniWin Technologies LLC（“OmniWin”“我们”）提供的端到端加密即时通讯应用。本政策说明我们处理哪些数据、用途以及你可以做的选择。本政策适用于 Keel 各客户端与本网站。" },
          { kind: "heading", text: "Keel 保护什么" },
          { kind: "paragraph", text: "消息与媒体在你的设备上加密，只在接收方设备上解密。私钥与助记词在你的设备本地生成并保存，不会发送给我们。服务器只中转与暂存密文，不会获得读取内容所需的密钥。" },
          { kind: "heading", text: "我们处理的数据" },
          {
            kind: "list",
            items: [
              "身份与密钥：你的地址与公钥。Keel 不使用邮箱、手机号或真实姓名。昵称由你自由输入，随加密消息信封传输，只有在对方收到你的消息后才能看到；在此之前对方只看到你的地址。服务器不会以可读形式存储或记录昵称，也不审核昵称。头像从应用内置的预置素材中选择，不支持上传，因此头像不属于用户内容。",
              "消息投递：密文、收发地址、时间戳、序号、投递状态与密文大小。我们存储这些元数据用于路由消息与管理投递。IP 地址仅用于限流与防范滥用，不随消息记录存储。",
              "设备：设备标识与最近活跃时间，用于登录与设备管理。",
              "媒体投递：加密后的媒体及大小、状态、过期时间等相关元数据，存放在 Cloudflare R2 供接收方下载。服务器无法读取媒体内容。",
              "关系与拉黑：消息请求、已接受的关系与你的拉黑列表，存储在服务器，用于处理请求与过滤不希望收到的消息。",
              "本地数据：助记词与密钥保存在你的设备上，由密码派生的 keystore 保护；本地消息库只保存密文，数据库由设备全盘加密与应用沙箱保护。你添加的联系人备注只保存在本机，从不上传。",
              "会员状态：你的会员状态与有效期。",
              "支付：iOS 由 Apple（App Store）处理，Android 由 Google（Google Play）处理。我们接收购买结果与交易信息，如产品、交易标识、购买与到期日期；我们不接触完整卡号。",
              "举报：被举报地址、你选择的举报分类、举报时间，以及只以带密钥的单向哈希形式存储的举报人地址。举报不会收集消息内容、消息 ID 或明文。举报按自动阈值评估，可能对被举报地址临时禁言或永久封禁，我们不承诺逐条回复。",
              "客服：你发送到客服邮箱的消息内容。",
              "技术数据：托管服务商 Cloudflare 会处理常规请求数据，如 IP 地址、时间与请求的 URL，用于提供并保护服务。",
            ],
          },
          { kind: "heading", text: "我们不收集的数据" },
          { kind: "paragraph", text: "Keel 不要求你提供邮箱、手机号或真实姓名来创建或使用身份。应用不含广告、分析或崩溃上报 SDK，不使用广告标识符，也不跨其他应用或网站追踪你。推送通知默认开启；我们不会利用推送令牌读取或分析你的消息。允许通知后，你的推送令牌与平台会发送到我们的自有中继，仅用于通过 Apple Push Notification service（iOS）或 Google Firebase Cloud Messaging（Android）投递通用提醒。通知提醒不包含消息内容或发送者，你可以随时在设置中关闭通知。昵称只随加密消息信封传输，不以可读形式保存在服务器；头像从内置素材中选择，因此不存在头像上传。" },
          { kind: "heading", text: "数据的使用方式" },
          { kind: "paragraph", text: "我们使用数据来提供并保护服务、投递消息与媒体、管理会员、处理支付、答复客服请求、防范滥用并执行限流，以及遵守法律。IP 地址仅用于限流与防范滥用，限流计数在 48 小时内过期。Keel 不含广告、分析 SDK 与跨应用追踪，我们不出售个人信息。" },
          { kind: "heading", text: "保留期限" },
          { kind: "paragraph", text: "未送达的消息密文最长保留 7 天，到期删除。" },
          { kind: "paragraph", text: "接收方设备确认收到后，已送达密文即从服务器删除。" },
          { kind: "paragraph", text: "未确认的加密媒体在 Cloudflare R2 中最长保留 7 天；接收方确认收到后，已存对象即被删除。不含内容的最小记录（媒体 ID、状态与时间戳）可能自上传起最长保留 14 天。" },
          { kind: "paragraph", text: "基于 IP 的限流计数在 48 小时内过期。" },
          { kind: "paragraph", text: "你的地址、公钥、会员记录、消息请求与拉黑列表在服务端身份存续期间保留。" },
          { kind: "paragraph", text: "举报记录（被举报地址、分类、举报时间，以及只以带密钥的单向哈希存储的举报人地址）用于执行上述阈值并维持永久封禁。被临时禁言地址的记录在禁言到期后清除，但已永久封禁的地址除外；未达到阈值的地址，其举报记录不按固定期限删除；永久封禁记录长期保留。举报记录不随账号删除而删除。" },
          { kind: "paragraph", text: "App Store 或 Google Play 的订阅与扣费由 Apple 或 Google 按其规则处理；删除本机数据或服务端账号不会取消商店订阅，请直接在商店订阅设置中取消（删除账号或卸载应用后仍可取消）。我们侧的交易账本随服务端账号删除。客服消息在问题处理所需期间内保留。" },
          { kind: "heading", text: "你的选择" },
          { kind: "paragraph", text: "你可以在应用内删除账户。默认只清除你设备上的数据；你也可以选择删除服务端数据，这会移除目录登记、会员、登录会话、设备与推送令牌、消息与关系、请求与拉黑、媒体与头像对象。举报记录按上文所述保留。在适用法律赋予相应权利的情况下，你可以请求访问、更正或删除个人信息，或反对特定处理。请联系我们，我们可能需要先核实你的身份。" },
          { kind: "heading", text: "信息共享" },
          { kind: "paragraph", text: "我们与提供托管、防护与存储的服务商（Cloudflare，含 Cloudflare R2）、处理支付的服务商（Apple App Store 与 Google Play）共享必要信息，并在法律要求时向主管机关提供。我们不出售个人信息。" },
          { kind: "heading", text: "安全" },
          { kind: "paragraph", text: "我们使用传输加密、消息内容与媒体的端到端加密以及访问控制，并将数据收集限制在服务所需范围内。任何传输或存储方式都无法做到绝对安全。" },
          { kind: "heading", text: "未成年人" },
          { kind: "paragraph", text: "Keel 面向 17 岁及以上用户，不面向儿童。我们不会在知情情况下收集儿童的个人信息。" },
          { kind: "heading", text: "演示版本" },
          { kind: "paragraph", text: "供应用商店审核使用的演示版本可能包含示例只读会话与仅存放在设备上的演示数据。演示模式有明确标识，可在应用内重置，不会给正式版本增加隐藏功能。" },
          { kind: "heading", text: "政策变更" },
          { kind: "paragraph", text: "我们可能更新本政策，更新时会修改上方的生效日期。请定期查看本页面以了解当前版本。" },
          { kind: "heading", text: "联系我们" },
          { kind: "paragraph", text: "隐私问题请联系：omniwin@dessage.org。" },
        ],
      },
      community: {
        title: "社区准则",
        blocks: [
          { kind: "paragraph", text: "禁止垃圾信息、骚扰、CSAM 或非法内容。端到端加密限制了服务端审核；地址级举报与拉黑是主要工具。举报时打开会话，在会话菜单中选择「举报」；消息请求卡片也提供「举报」。选择分类即提交。举报作用于发送方地址，仅记录分类信息（不含消息内容）。Keel 可能根据举报在中继侧自动禁言或永久封禁被举报地址。拉黑后会从你的会话列表中隐藏并停止通知；拉黑期间双方的消息都无法送达。解除拉黑后立即生效：已接受的会话直接恢复通信；未被接受的对方可以立即重新发送请求。" },
        ],
      },
    },
    startupFailed: "Keel 无法启动，请重试。",
  },
  terms: {
    title: "条款已更新",
    body: "《服务条款》、《隐私政策》或《社区准则》有变更。接受当前版本后才能继续。",
    versionAccepted: "已接受版本",
    versionCurrent: "当前版本",
    version: (accepted, current) => `已接受版本 ${accepted} · 当前版本 ${current}`,
    accept: "接受并继续",
    accepting: "正在接受…",
    acceptFailed: "无法记录你的接受，请重试。",
    exportDelete: "导出并删除身份",
  },
  lock: {
    title: "Keel已被锁定",
    timeoutLede: "输入密码以继续",
    defaultLede: "输入密码以继续",
    bioInvalidated:
      "生物识别登录已被重置。请用密码解锁，然后在设置中重新开启。",
    passwordLabel: "密码",
    passwordPlaceholder: "请输入密码",
    unlock: "解锁",
    unlocking: "解锁中…",
    usePassword: "使用密码",
    biometricPrompting: "正在验证生物识别…",
    retryBiometrics: "重试生物识别",
    softLede: "使用生物识别继续。",
    softUnavailable: "生物识别不可用。请使用密码。",
    biometricFailed: "生物识别解锁失败，请使用密码。",
    biometricLockout: (seconds) =>
      `生物识别已锁定，请在 ${seconds} 秒后重试或使用密码。`,
    emptyPassword: "请输入密码。",
    wrongPassword: "密码不正确。",
    failed: "出了点问题，请重试。",
    lockFailedTitle: "无法锁定",
    lockFailedLede: "保险库可能仍处于解锁状态。请在离开应用前重试。",
  },
  home: {
    lockNow: "立即锁定",
    settings: "设置",
    networkFailed: "网络连接失败，请检查网络后重试。",
  },
  sessionEnded: {
    title: "已在其它地方登录",
    body: "同一地址同一时间只能在一台设备上登录。此设备已退出登录，你可以在这里重新登录，并使其他设备上的登录失效。",
    help: "如非本人操作，可重新登录使其下线。",
    relogin: "在本机重新登录",
    confirmTitle: "重新登录并让其他设备下线？",
    confirmBody:
      "继续后，其他设备上的登录会立即失效，本机将恢复使用；其他设备已退出时，本机可直接恢复登录。",
    confirmVerifyNote: "继续后需要验证你的密码或生物识别。",
    confirm: "继续",
    cancel: "取消",
    verifyTitle: "验证身份",
    verifyBody: "输入密码或使用生物识别，以重新登录并使其他设备下线。",
    unlock: "解锁并重新登录",
    busy: "正在重新登录…",
    reloginProgress: "正在恢复连接，请稍候",
    retry: "重试",
    offline: "无法连接网络，请检查网络后重试。",
    failed: "重新登录失败，请重试。",
    again: "刚刚重新登录后，又在其他地方登录。本机不会自动重试。",
    expiredTitle: "登录已失效",
    expiredBody: "此设备已退出登录，请重新登录以继续使用。",
  },
  network: {
    unreachable: {
      title: "无法连接网络",
      body: "请检查网络后重试。若 Keel 的无线数据被关闭，请在设置中开启。",
      iosFirstUse: "首次使用时请在系统弹窗中允许 Keel 使用无线数据。",
      iosPath: "设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络",
      androidPath: "设置 → 应用 → Keel → 流量使用（因机型而异）",
    },
    openSettings: "前往设置",
    retry: "重试",
    later: "稍后",
  },
  chats: {
    title: "聊天",
    loading: "正在加载会话…",
    checking: "正在检查新消息…",
    retrying: "正在重试…",
    emptyTitle: "还没有会话",
    emptyBody: "新聊天以消息请求开始。添加对方开始聊天，或分享你的地址让别人添加你。",
    newChat: "新建聊天",
    myInfo: "我的信息",
    myInfoDesc: "出示二维码或复制地址，让别人添加你",
    addSomeone: "添加对方",
    addSomeoneDesc: "输入地址或扫描对方的二维码",
    requests: "消息请求",
    requestsAria: (count) => `消息请求，${count} 条待处理`,
    pending: "待接受",
    noMessages: "还没有消息",
    newMessage: "新消息",
    requestExpired: "请求已过期",
    unreadAria: (count) => `${count} 条未读`,
    pin: "置顶",
    unpin: "取消置顶",
    markUnread: "标为未读",
    markRead: "标为已读",
    swipeUnreadShort: "标为未读",
    swipeReadShort: "标为已读",
    fold: "折叠",
    unfold: "取消折叠",
    delete: "删除",
    deleteLocalChat: "删除本机会话",
    markedUnread: "标为未读",
    pinned: "置顶",
    pinnedAria: "已置顶",
    foldedTitle: "已折叠会话",
    foldedState: "已折叠",
    foldedCount: (count) => `已折叠会话（${count}）`,
    foldedUnread: (count) => `${count} 条未读`,
    foldedExpand: "展开已折叠会话",
    foldedCollapse: "收起已折叠会话",
    foldedNote:
      "折叠不会拉黑对方，对方仍可发消息；仅收进本机折叠组，不屏蔽系统通知。",
    actionsHint: "长按打开操作",
    actionsTitle: "会话操作",
    cancel: "取消",
    deleteTitle: "删除本机会话？",
    deleteBody:
      "仅删除本机上的聊天记录、媒体、草稿与未发送内容，对方不受影响，也不会收到通知，已接受的关系保留。删除后本机不再显示该好友入口，直到对方发来新消息或你重新用其地址发起会话；此操作不可恢复。",
    deleteConfirm: "删除本机会话",
    deletedToast: "已删除",
    actionFailed: "操作失败，请重试。",
    deleteFailed: "删除失败，请重试。",
    errorTitle: "会话加载失败",
    errorNetwork: "网络错误，未标记任何已读。",
    errorOffline: "无法连接网络，请检查网络后重试。",
    errorGeneric: "出了点问题，请重试。",
    errorRef: (code) => `错误编号 · ${code}`,
    rateLimitTitle: "登录尝试过于频繁",
    rateLimitBody: "该网络的登录尝试次数过多，这是临时限制。",
    rateLimitWait: (clock) => `请在 ${clock} 后重试。`,
    rateLimitRetry: (clock) => `${clock} 后可重试`,
  },
  shareAddress: {
    title: "我的信息",
    addressLabel: "我的 Keel 地址",
    copyAddress: "复制地址",
    lede: "让别人扫描二维码或复制你的地址，向你发送消息请求。",
    save: "保存二维码",
    saved: "已保存到相册",
    saveFailed: "二维码保存失败",
  },
  chat: {
    loading: "正在加载消息…",
    inputPlaceholder: "消息",
    send: "发送",
    sendToCurrentChat: "发送到当前聊天",
    cancel: "取消",
    pendingNotice: "请求已发送，等待对方接受。对方接受后，你才能继续发送或添加图片和语音。",
    newMessages: "新消息",
    pendingPlaceholder: "等待对方接受…",
    blockedNotice: "你已拉黑对方。解除拉黑后可立即恢复发送。",
    blockedSend: "你已经被拉黑，消息无法送达。",
    blockedSendOwn: "消息无法送达。你已拉黑对方，解除拉黑后可重新发送。",
    expiredRequestNotice: "请求已过期，可重新发送",
    notDeliveredNotice: "消息未送达，可重新发送。",
    blockedPlaceholder: "已拉黑 · 无法发送",
    textNearLimit: (limitKib) => `已接近 ${limitKib} KiB 文字上限。`,
    textTooLong: (limitKib) => `文字超出 ${limitKib} KiB 上限，请缩短后再发送。`,
    sendFailed: "发送失败，请重试。",
    sending: "发送中…",
    sent: "已发送",
    delivered: "已送达",
    failed: "未送达",
    expired: "已过期",
    loadFailed: "消息加载失败。",
    loadEarlier: "加载更早的消息",
    loadingEarlier: "正在加载更早的消息…",
    retryEarlier: "更早的消息加载失败，请重试。",
    attach: "添加照片",
    attachLibrary: "相册",
    attachCamera: "拍照",
    attachLibraryHint: "JPEG、PNG 或 WebP",
    attachCameraHint: "相机",
    attachPrivacyNote:
      "照片最大 10 MB，每次最多 9 张。服务器副本在发送 7 天后删除，或对方确认收到后提前删除。",
    photo: "图片",
    photoPreview: "图片预览",
    sendingPhoto: "正在发送图片…",
    mediaEncrypting: "加密中…",
    mediaUploadedWaiting: "已上传，等待确认",
    mediaUploading: "上传中…",
    outboxQueued: "排队中",
    outboxSyncing: "同步中…",
    mediaDownloading: "下载中…",
    mediaDecrypting: "解密中…",
    mediaWriting: "写入中…",
    attachFailed: "图片添加失败，请重试。",
    recordVoice: "按住录制语音",
    recordBusy: "暂时无法录音，请稍后再试。",
    recordingReleaseToSend: "松开发送",
    recordingSlideToCancel: "上滑取消 · 最长 1:00",
    recordingReleaseToCancel: "松开取消",
    recordingLimitReached: "已达 1:00 上限，正在发送",
    microphoneDeniedTitle: "需要麦克风权限",
    microphoneDeniedBody: "请在系统设置中允许麦克风权限，以发送语音消息。",
    cameraDeniedTitle: "需要相机权限",
    cameraDeniedBody: "请在系统设置中允许相机权限，以拍照发送。",
    openSettings: "打开设置",
    mediaLoadFailed: "图片加载失败。",
    mediaUnavailable: "该媒体已不可用。",
    voiceLoadFailed: "语音加载失败。",
    voicePlaybackFailed: "语音播放失败。",
    voiceSendFailed: "语音发送失败，请重试。",
    mediaSendFailed: "图片发送失败，请重试。",
    mediaTooLarge: "照片超过 10 MB 上限。",
    mediaFormatUnsupported: "不支持此格式，请使用 JPEG、PNG 或 WebP。",
    downloadProgress: (percent) => `正在下载 ${percent}…`,
    membersOnlyShort: "仅限会员",
    play: "播放",
    pause: "暂停",
    buffering: "缓冲中…",
    voiceMessage: "语音消息",
    reply: "回复",
    info: "信息",
    messageDetails: "消息详情",
    from: "发送自",
    sentAt: "发送时间",
    status: "状态",
    receivedByServer: "服务端接收时间",
    received: "已接收",
    copyMessage: "复制消息",
    replyUnavailable: "引用的消息不可用",
    you: "您",
    cancelReply: "取消回复",
    voice: "语音",
    quoteFrom: (name) => `引用 ${name} 的消息`,
    quotePhotoPreview: "预览引用的图片",
    playThroughSpeaker: "通过扬声器播放",
    playThroughEarpiece: "通过听筒播放",
    playingThroughHeadphones: "通过耳机播放",
    playingThroughBluetooth: "通过蓝牙播放",
    voiceMutedHint: "已静音，关闭静音后可外放。",
    voiceRouteFailed: "无法切换播放通道。",
    voiceUnplayedAria: "播放，未播放的语音消息",
    zoomHint: "双指缩放",
    zoomHintBrowse: "双指缩放 · 左右滑动浏览",
    previousPhoto: "上一张图片",
    nextPhoto: "下一张图片",
    viewerPosition: (current, total) => `第 ${current} 张，共 ${total} 张`,
    viewerPrivacyNote: "服务器副本在发送 7 天后删除，或对方确认收到后提前删除。",
    voiceAria: (duration) => `语音消息，${duration}`,
    playbackComingSoon: "播放即将支持",
    unknownMessage: "此消息来自更新版本的 Keel，请升级后查看。",
    undecodableMessage: "有一条消息无法显示。",
    viewContact: "查看联系人",
    reportConversation: "举报会话",
    envelope: {
      title: "加密消息",
      hint: "点按显示",
      decrypting: "正在解密…",
      errorTitle: "无法显示这条消息",
      errorHint: "点按重试",
      unavailable: "这条消息已不可用。",
      ariaIncoming: "收到的加密消息。点按显示。",
      ariaOutgoing: "发出的加密消息。点按显示。",
      ariaBusy: "正在解密消息",
      shownLive: "已显示消息。",
      errorLive: "无法显示这条消息，点按重试。",
    },
  },
  media: {
    pick: {
      partial: (total, failed) => `所选 ${total} 张中 ${failed} 张读取失败，其余已加入发送`,
      allFailed: "所选图片读取失败，请重试",
      max: "最多发送前 9 张",
    },
    busy: "媒体暂时不可用，请稍后再试。",
  },
  photoPicker: {
    recents: "最近项目",
    albums: "相册",
    switchAlbumAria: "切换相册",
    expandAria: "全屏",
    viewPhotoAria: "查看大图",
    preview: "预览",
    original: "原图",
    send: "发送",
    sending: "发送中…",
    loading: "正在加载照片…",
    empty: "没有照片",
    loadFailed: "照片加载失败",
    forbiddenTitle: "需要访问相册",
    forbiddenBody: "请在系统设置中允许 Keel 访问照片，然后返回重试。",
    selectAria: "选择",
    deselectAria: "取消选择",
    previewPosition: (current, total) => `第 ${current} 张，共 ${total} 张`,
  },
  requests: {
    title: "消息请求",
    loading: "正在加载消息请求…",
    emptyTitle: "没有消息请求",
    emptyBody: "新的请求会出现在这里。",
    accept: "接受",
    acceptBusy: "正在接受…",
    retrying: "正在重试…",
    reject: "拒绝",
    block: "拉黑",
    show: "显示",
    filtered: "已过滤",
    filteredNotice: "可能是垃圾信息或骚扰。内容已被本地过滤隐藏。",
    newRequest: "新消息请求",
    rejectTitle: "拒绝并拉黑？",
    rejectBody: "对方将无法再给你发消息。拒绝后会立即拉黑；你之后可以在设置中解除拉黑，解除后对方可以立即重新发送请求。",
    rejectConfirm: "拒绝并拉黑",
    rejectedToast: "已拒绝并拉黑",
    cancel: "取消",
    actionFailed: "操作失败，请重试。",
    errorTitle: "消息请求加载失败",
    errorNetwork: "网络错误，未做任何更改。",
    errorOffline: "无法连接网络，请检查网络后重试。",
    errorGeneric: "出了点问题，请重试。",
    errorRef: (code) => `错误编号 · ${code}`,
    envelope: {
      aria: "加密消息预览。点按显示。",
    },
  },
  newChat: {
    title: "添加对方",
    addressLabel: "对方的 Keel 地址",
    addressPlaceholder: "「粘贴识别」或手动输入 Keel 地址",
    messageLabel: "第一条消息",
    messagePlaceholder: "打个招呼…",
    next: "下一步",
    sendRequest: "发送请求",
    requestNote:
      "第一条消息将作为消息请求发送（仅文字）。对方接受后，你才能继续发送或添加图片和语音。",
    checking: "正在校验地址…",
    sending: "正在发送…",
    invalidAddress: "这不像一个有效的 Keel 地址。",
    notFound: "此地址没有 Keel 账号。",
    networkError: "网络错误，请重试。",
    failed: "发送失败，请重试。",
    blocked: "你已经被拉黑，无法发送建立会话的请求。",
    blockedOwn:
      "消息无法送达：你已拉黑对方，无法发送建立会话的请求。解除拉黑后可重新发送。",
    hint: "应用不会猜测或自动更正地址。",
    scan: "扫描二维码",
    scanSubtitle: "扫描对方的二维码名片",
    required: "必填",
    toLabel: "发送给",
    changeAddress: "修改",
    changeAddressAria: "修改地址",
    sendHint: "请先填写第一条消息，才能发送请求。",
    ownAddress: "这是你的 Keel 地址，请分享给朋友，让他们添加你。",
    viewMyInfo: "查看我的信息",
    checkFailed: "无法校验此地址，请重试。",
  },
  messageLink: {
    addressTitle: "Keel 地址",
    ownAddressNote: "这是你的地址。",
    sendMessage: "发消息",
    linkTitle: "打开链接？",
    hostLabel: "主机",
    urlLabel: "链接",
    open: "打开",
    copyLink: "复制链接",
    linkCopied: "链接已复制。",
    copyLinkFailed: "无法复制此链接。",
    openFailed: "无法打开此链接，请复制后使用。",
  },
  scan: {
    title: "扫描二维码",
    hint: "对准对方的地址二维码",
    manual: "手动输入地址",
    torchOn: "打开手电筒",
    torchOff: "关闭手电筒",
    deniedTitle: "相机权限已关闭",
    deniedBody:
      "Keel 需要相机来扫描二维码；画面只在本地识别，不保存、不上传。",
    restrictedTitle: "相机被系统限制",
    restrictedBody: "如为设备限制，需在「设备管理」或家长控制中调整。",
    openSettings: "打开设置",
    unavailableTitle: "相机不可用",
    unavailableBody: "这台设备没有可用的相机，可以手动输入地址。",
    startFailedTitle: "相机启动失败",
    startFailedBody: "相机可能正被其他应用占用，请重试。",
    readFailedTitle: "无法读取相机权限",
    readFailedBody: "请重试，或手动输入地址。",
    retry: "重试",
    notKeel: "这不是 Keel 地址",
    badChecksum: "地址校验失败，请重新扫描",
    ownAddress: "这是你自己的地址",
    multiple: "画面里有多个二维码，请只对准一个",
    success: "地址已识别",
  },
  blocked: {
    loading: "正在加载已拉黑账号…",
    emptyTitle: "暂无已拉黑账号",
    emptyBody: "拉黑的地址会出现在这里。",
    block: "拉黑",
    blocking: "正在拉黑…",
    blockFailed: "拉黑失败，请重试。",
    blockConfirmTitle: "拉黑此人？",
    blockConfirmHide: "会话将从你的列表中隐藏。",
    blockConfirmPush: "不再接收对方的消息通知。",
    blockConfirmSend: "拉黑期间，双方的消息都无法送达。",
    blockConfirmUndo: "之后可在设置中解除拉黑；解除立即生效。",
    blockedToast: "已拉黑。双方的消息都无法送达。",
    unblock: "解除拉黑",
    unblocking: "正在解除…",
    note: "解除拉黑后立即生效：已接受的会话直接恢复通信；未接受的陌生人可以立即重新发送请求。",
    unblocked: "已解除拉黑，立即生效。",
    actionFailed: "解除失败，请重试。",
    errorTitle: "已拉黑账号加载失败",
    errorNetwork: "网络错误，未做任何更改。",
    errorGeneric: "出了点问题，请重试。",
    errorRef: (code) => `错误编号 · ${code}`,
  },
  demo: {
    badge: "演示",
    localOnly: "演示数据，仅本地",
    chatNotice: "演示数据，仅本地；不会发送任何内容。",
    settingsRow: "演示模式",
    title: "演示模式",
    explain:
      "此版本展示示例会话、请求与黑名单。所有内容只留在这台设备：不发送消息，也不连接服务器。",
    restart: "重新开始演示",
    restartHint:
      "与删除账号相同，先擦除本地保险库并清空示例演示数据，然后回到首启引导；条款记录会保留。",
    reset: "重置演示数据",
    resetDone: "演示数据已重置。",
    requestPreview: "你好！明天咖啡还约吗？",
    spamPreview: "免费礼品卡领取：bit.ly/demo-claim",
    reportedTag: "已举报",
    incoming: ["嗨，这是演示会话。", "也可以看看请求和黑名单列表。"],
    outgoing: ["收到——这里的一切都只在本地。"],
  },
  report: {
    title: "举报",
    close: "关闭",
    alsoBlock: "同时拉黑此人",
    cancel: "取消",
    lede:
      "Keel 读不到你的消息。举报只针对这个地址，分类信息仅作记录。",
    categoryHint: "选择分类后立即提交。",
    submitting: "正在提交举报…",
    categories: {
      spam: "垃圾信息",
      harassment: "骚扰",
      csam: "儿童性虐待内容",
      other: "其他问题",
    },
    receiptTitle: "举报已收到",
    receiptIdLabel: "举报编号",
    receiptTimeLabel: "受理时间",
    receiptDone: "完成",
    receiptNote: "举报直接进入中继的自动检查并按规则处置，不设人工逐条查看；我们不承诺个别的处理结果。",
    blockFailedNote: "举报已提交，但拉黑失败。",
    errorNetwork: "网络错误，举报未发出。",
    errorInvalid: "该举报无法提交。",
    errorRateLimited: "举报次数过于频繁，请稍后再试。",
    rateLimitWait: (clock) => `请在 ${clock} 后重试。`,
    errorGeneric: "举报提交失败。",
    retryHint: "重新选择分类即可重试。",
    targetLine: (label) => `举报对象：${label}`,
    messageMenuTitle: "消息",
    headerMenuTitle: "会话",
    copy: "复制",
    report: "举报",
    copyFailed: "复制这条消息失败。",
    messageCopied: "消息已复制。",
    copyImage: "复制图片",
    imageCopied: "图片已复制。",
    imageCopyFailed: "复制图片失败。",
  },
  profile: {
    contactTitle: "联系人",
    loading: "正在加载资料…",
    loadFailed: "资料加载失败。",
    avatar: "头像",
    pickerTitle: "选择头像",
    pickerHint: "昵称与头像随消息发送。",
    emoji: "表情",
    scenery: "风景",
    reroll: "换一个",
    done: "完成",
    nicknamePlaceholder: "昵称",
    nicknameCount: (count) => `${count}/24`,
    nicknameEmpty: "请输入昵称。",
    nicknameTooLong: "昵称不能超过 24 个字符。",
    nicknameInvalid: "请去掉不可见字符。",
    addressLabel: "地址",
    copyAddress: "复制地址",
    addressCopied: "地址已复制。",
    copyFailed: "无法复制地址。",
    noteLabel: "备注",
    notePlaceholder: "添加备注",
    noteSaved: "备注已保存。",
    noteUnset: "暂无备注",
    noteHint: "最多 64 个字符，仅你可见；留空即删除。",
    noteCount: (count) => `${count}/64`,
    noteTooLong: "备注不能超过 64 个字符。",
    noteInvalid: "请去掉不可见字符。",
    save: "保存",
    saveFailed: "保存失败，请重试。",
    cancel: "取消",
    edit: "编辑",
  },
  account: {
    title: "账号",
    addressGroup: "地址",
    qrTitle: "你的地址",
    changeAvatar: "更换头像",
    changeNickname: "修改昵称",
    showQr: "显示二维码",
    qrHint: "让对方扫描这个二维码，或复制地址发给他",
    exportMnemonic: "导出恢复短语",
    requiresPassword: "需要密码",
    dangerZone: "危险操作",
    logoutKeeps: "聊天保留",
    deleteEntry: "删除账号",
    deleteTitle: "删除账号",
    consequences: [
      "本机密钥、钱包、聊天与本地数据将被删除。",
      "此操作不可恢复，只能通过恢复短语重新导入。",
    ],
    consequenceSubscription:
      "删除不会取消商店自动续订；如需取消，请到 App Store / Google Play 操作。",
    consequenceServer: [
      "服务端账号、会员与订阅绑定将被删除。",
      "本机密钥、钱包、聊天与本地数据也将被删除，且不可恢复。",
    ],
    subWarningTitle: "删除不会取消自动续订",
    subWarningBody: (store) =>
      `你的会员由 ${store} 自动续订；删除账号或本机数据都不会停止扣费。`,
    subWarningNote: "请在商店中确认取消；Keel 不会代为取消。",
    subManage: "管理订阅",
    subManageFailed:
      "无法打开商店订阅管理，请手动前往 App Store / Google Play 取消。",
    subStoreGuide:
      "请在 iPhone 设置 → Apple 账户 → 订阅（或 App Store → 头像 → 订阅）或 Google Play → 付款和订阅 → 订阅 中取消。",
    subAfterDelete:
      "即使彻底删除账号或卸载应用，仍可在系统订阅管理中取消 Keel 订阅：iOS 打开「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）；Android 打开 Google Play →「付款和订阅 → 订阅」。",
    cancelSubPromptTitle: "要管理订阅吗？",
    cancelSubPromptBody:
      "删除账号不会取消自动续订。你可以先前往系统订阅管理取消。",
    cancelSubPromptIos:
      "iOS：iPhone「设置 → Apple 账户 → 订阅」（或 App Store → 头像 → 订阅）→ 选择 Keel → 取消订阅",
    cancelSubPromptAndroid:
      "Android：Google Play →「付款和订阅 → 订阅」→ 取消",
    cancelSubPromptStillAvailable:
      "即使账号已彻底删除或卸载 Keel，仍可通过以上系统设置取消；Keel 不会代为取消，也不会自动得知取消结果。",
    cancelSubPromptNow: "管理订阅",
    cancelSubPromptLater: "不去",
    cancelSubPromptOpening: "正在打开…",
    cancelSubPromptOpenFailed:
      "无法打开订阅管理，请在系统设置中取消。",
    cancelSubPromptRetry: "重试",
    cancelSubPromptUnavailable:
      "此设备无法打开订阅管理，请在系统设置中取消。",
    cancelSubPromptOffline:
      "当前离线，无法打开订阅管理。",
    passwordLabel: "密码",
    passwordPlaceholder: "密码",
    wrongPassword: "密码错误。",
    understandLocal: "我明白本机数据删除后不可恢复，且不会取消自动续订。",
    understandServer:
      "我明白服务端账号删除后不可恢复，且不会取消自动续订。",
    choiceLegend: "删除范围",
    choiceLocal: "仅删除本机数据",
    choiceLocalNote: "保留服务端账号与会员",
    choiceServer: "同时删除服务端账号",
    choiceServerNote:
      "含会员与订阅绑定；删除前会提示管理订阅",
    offlineNote: "当前离线，仅可删除本机数据。",
    offlineServerChoiceNote:
      "当前离线，联网后才能删除服务端账号。",
    stepScope: "选择删除范围",
    stepVerify: "输入密码",
    stepReview: "确认删除后果",
    stepProgress: (current, total) => `步骤 ${current} / ${total}`,
    next: "下一步",
    previous: "上一步",
    required: "必填",
    passwordHint: "输入密码后可继续。",
    needAgree: "勾选「我明白」后可继续。",
    deleteLocal: "删除本机数据",
    deleteEverywhere: "删除账号",
    confirmTitle: "确认删除账号？",
    confirmTitleLocal: "确认删除本机数据？",
    confirmBody: (server) =>
      server
        ? "服务端账号、会员与订阅绑定将被删除，且无法恢复。确认后会立即开始删除，期间不可返回。"
        : "本机数据将立即删除且不可恢复；服务端账号与会员保留。",
    confirmDeleteAnyway: "仍要删除",
    confirm: "删除",
    cancel: "取消",
    progressServerTitle: "服务器数据正在删除…",
    progressServerBody:
      "正在等待服务器确认删除完成。请保持应用打开并停留在本页面；删除期间不能返回、重新登录、恢复购买或再次订阅。",
    progressLocalTitle: "本地数据正在擦除…",
    progressLocalOnlyTitle: "正在仅删除本机数据…",
    progressLocalOnlyBody:
      "正在擦除本机上的本地数据，本次仅在本机删除、不涉及服务器数据；服务端账号与会员保留，删除不会取消自动续订。",
    progressSubscriptionNote:
      "未取消的自动续订仍会继续扣费，请在商店中取消。",
    progressNote:
      "请保持应用打开并停留在进度页。删除期间不能返回、重新登录、恢复购买或再次订阅。未取消的自动续订仍会扣费，请到商店取消。",
    deleteErrorTitle: "删除尚未完成",
    deleteErrorBody: "删除尚未完成，请重试以重新检查删除状态。",
    deleteErrorOffline:
      "当前离线，无法确认删除状态。请联网后重试以重新检查状态。",
    deleteErrorTimeout:
      "检查删除状态超时，删除可能仍在进行中。请重试以重新检查状态。",
    deleteErrorRetry: "重试",
    deleteErrorRetrying: "正在重试…",
    doneLocal:
      "本机数据已清除；服务端账号与会员保留。如未取消订阅，请前往商店取消。",
    errorNetwork: "网络错误，未擦除任何数据。请重试。",
    errorInvalid: "此密码无法使用。",
    errorGeneric: "删除未开始。",
    retryHint: "重新输入密码后再试。",
  },
  exportSecret: {
    intro: [
      "任何人拿到这些内容，都能控制你的身份和钱包。",
      "Keel 从不上传，也不会自动复制。",
      "关闭、离开或锁屏后，内容会立即从界面清除。",
    ],
    beginFailed: "无法开启受保护的导出，请重试。",
    passwordTitle: "输入密码",
    passwordMnemonic: "正在导出恢复短语。",
    wrongPassword: "密码不正确。",
    failed: "导出失败，请重试。",
    exportAction: "导出",
    warningBar: "不要截图，不要发给任何人。",
    warningRisk: "任何人拿到这些内容，都能控制你的身份和钱包。",
    autoHideIn: (seconds) => `${seconds} 秒后自动隐藏`,
    autoHideImmediate: "返回、离开、锁屏或切到后台会立即清除本页内容",
    copyHintMnemonic: "仅复制单词，不含编号；不要粘贴到聊天、邮件或笔记。",
    wordLabel: (position, word) => `第 ${position} 个词：${word}`,
    copy: "复制",
    copiedWarning: "已复制。不要粘贴到聊天、邮件或笔记。",
    copyFailed: "复制失败，请再试一次。",
    done: "完成并清除",
    backAndClear: "返回并清除",
  },
  settings: {
    title: "设置",
    groups: {
      general: "通用",
      security: "安全",
      membership: "会员",
      help: "帮助与法律",
      about: "关于",
    },
    rows: {
      membership: "会员",
      support: "支持",
      reportAbuse: "举报滥用",
      about: "关于 Keel",
      communityReporting: "社区准则与举报",
      terms: "服务条款",
      privacy: "隐私政策",
      licenses: "开源许可",
      productBoundary: "Keel 是什么",
    },
    docs: {
      licenses: {
        title: "开源许可",
        blocks: [
          { kind: "paragraph", text: "Keel 使用开源组件。预置头像素材：微软 Fluent Emoji（3D），© Microsoft Corporation，依 MIT 许可证授权（以所列英文许可证文本为准）。MIT License: Copyright (c) Microsoft Corporation. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. 风景头像为 Openverse 的 CC0-1.0 照片，无需署名。完整依赖声明将随发布构建一并公布。" },
        ],
      },
      productBoundary: {
        title: "Keel 是什么",
        blocks: [
          { kind: "paragraph", text: "Keel 是身份钱包与私密通讯工具：在你的设备本地生成并保管身份与通信密钥。它不持有、托管或代管任何资产，也不是银行或托管机构。Keel 不提供支付、转账、代付矿工费、代币发行、兑换、法币出入金、借贷、质押、代签名或任何链上交易入口。会员订阅计费不属于加密资产支付。" },
        ],
      },
      communityReporting: {
        title: "社区准则与举报",
        blocks: [
          { kind: "paragraph", text: "禁止垃圾信息、骚扰、CSAM 或非法内容。端到端加密限制了服务端审核；地址级举报与拉黑是主要工具。举报时打开会话，在会话菜单中选择「举报」；消息请求卡片也提供「举报」。选择分类即提交。举报作用于发送方地址，仅记录分类信息（不含消息内容）。Keel 可能根据举报在中继侧自动禁言或永久封禁被举报地址。拉黑后会从你的会话列表中隐藏并停止通知；拉黑期间双方的消息都无法送达。解除拉黑后立即生效：已接受的会话直接恢复通信；未被接受的对方可以立即重新发送请求。" },
        ],
      },
    },
    aboutPage: {
      version: "版本",
      legal: "法律",
      product: "产品",
    },
    linkUnavailable: "无法在应用内打开此链接，请复制后使用。",
    account: {
      you: "你",
      free: "Free",
      plus: "Plus",
      lockNow: "立即锁定",
      lockFailed: "锁定失败，请重试。",
      lockStuckTitle: "Keel 仍未锁定",
      lockStuckBody: "锁定失败，保险库可能仍处于解锁状态。离开应用前请重试。",
      lockStuckRetry: "重试",
    },
    securityGroups: {
      lock: "锁定",
    },
    appearance: {
      title: "外观",
      system: "跟随系统",
      light: "浅色",
      dark: "深色",
    },
    lockPassword: "锁定与密码",
    autoLock: {
      title: "自动锁定",
      hint: "在后台停留超过该时长后，Keel 会锁定并要求输入密码，不可关闭。",
      changed: "已更新自动锁定。下次退到后台时生效。",
      describe: (minutes) =>
        minutes === 15
          ? "更快锁定，适合共用设备。"
          : minutes === 240
            ? "减少输入密码次数，适合仅自己使用的设备。"
            : "默认。",
    },
    autoLockValue: (minutes) =>
      minutes === 15
        ? "15 分钟"
        : minutes === 60
          ? "1 小时"
          : minutes === 240
            ? "4 小时"
            : `${minutes} 分钟`,
    autoDecrypt: {
      label: "自动解密消息",
      desc: "关闭后，消息会保持加密信封，点按后才显示。已打开的消息在 Keel 锁定或重启前保持可见。",
      readFailed: "无法读取此设置。消息暂时保持加密信封。",
      saveFailed: "保存失败，请重试。",
    },
    disappearing: {
      title: "消息自动删除",
      loading: "正在读取…",
      off: "关闭（不清理）",
      nextSignIn: "下次登录",
      day1: "1 天",
      days3: "3 天",
      days7: "7 天",
      note: "关闭（不清理）时不会清理消息。选择 1 天、3 天或 7 天后，消息到期会自动清理。更改此设置后，你在所有聊天中新发送的消息都会按此处理；不按联系人分别设置，已发送的消息不受影响。",
      nextSignInNote:
        "下次登录：每次打开 App 或重新登录并解锁后，自动清除本机所有会话的消息内容（含图片与语音），会话列表保留。只清除本机，不影响对方。本次登录期间的新消息会在下一次登录时清除。",
      readFailed: "无法读取当前设置，请选择一项以重新设置。",
    },
    address: {
      title: "我的地址",
      copy: "复制",
      copied: "已复制",
      copyFailed: "复制失败，请手动选择文本。",
    },
    passwordPrompt: "输入密码以更改生物识别解锁。",
    passwordLabel: "密码",
    passwordPlaceholder: "密码",
    save: "保存",
    cancel: "取消",
    wrongPassword: "密码不正确。",
    actionFailed: "出了点问题，请重试。",
    biometricsHint:
      "软锁使用生物识别；未开启时，应用在后台后仍保持解锁。设备生物识别发生变化时，应用会要求输入密码。",
    biometry: "生物识别",
    biometryIos: "Face ID",
    biometryTouchId: "Touch ID",
    biometryAndroid: "指纹",
    biometryMacos: "Touch ID",
    biometryWindows: "Windows Hello",
    biometryUnavailable: "此设备不可用",
    biometryNotEnrolled: "未录入",
    biometricConfirmTitle: (name, on) => `${on ? "开启" : "关闭"} ${name}？`,
    biometricTurnOn: "开启",
    biometricTurnOff: "关闭",
    changePassword: "修改密码",
    currentPasswordLabel: "当前密码",
    newPasswordLabel: "新密码",
    confirmPasswordLabel: "确认新密码",
    duressPassword: "自毁密码",
    duressOn: "已开启",
    duressOff: "已关闭",
    duressLabel: "自毁密码",
    duressConfirmLabel: "确认自毁密码",
    duressEnableNote:
      "在解锁界面输入自毁密码会静默擦除本机保险库，不可恢复，只能用恢复短语重建。",
    duressDisableNote: "关闭后，自毁密码不再生效。",
    duressConfirmOn: "开启自毁密码？",
    duressConfirmOff: "关闭自毁密码？",
    duressTurnOn: "开启",
    duressTurnOff: "关闭",
    blockedAccounts: "已拉黑账号",
    logout: "退出登录",
    logoutConfirmTitle: "退出登录？",
    logoutConfirmBody:
      "将从本机删除刷新令牌；本机聊天记录保留，之后可重新登录。账号、会员与订阅不受影响。",
    logoutConfirm: "退出登录",
    logoutFailed: "退出登录失败，请重试。",
    invalidPassword: "密码不符合要求。",
    passwordMismatch: "两次输入的密码不一致。",
    passwordHint: "至少 8 个字符。",
    passwordTooShort: "请至少输入 8 个字符。",
    passwordRejected: "请换一个密码。",
    passwordChanged: "密码已修改。",
    duressSameAsPassword: "自毁密码必须与正常密码不同。",
    saved: "已保存。",
    permissions: "应用权限",
    permissionDenied: "已拒绝",
    permissionRestricted: "受限",
    permissionOpenSettings: "打开设置",
    permissionReadFailed: "无法读取权限状态。",
    storage: {
      title: "存储与数据",
      cache: "缓存",
      viewCache: "查看缓存",
      thumbnails: "缩略图",
      logs: "日志",
      orphanTemp: "其他临时文件",
      other: "其他",
      userData: "用户数据",
      database: "消息数据库",
      databaseNote: "含数据库开销",
      mediaStore: "媒体存储",
      mediaStoreNote: "收发过的加密媒体文件",
      drafts: "草稿（不跨重启）",
      draftsNote: "上次退出遗留的草稿会在下次启动时清理",
      autoCleanup: "自动清理",
      daily: "每日",
      weekly: "每周",
      monthly: "每月",
      clear: "清理缓存",
      clearing: "正在清理…",
      confirm: "清理",
      confirmTitle: "清理缓存？",
      confirmBody:
        "将删除可再生的临时文件（解密查看副本、缩略图、日志、孤儿临时文件），不会删除消息或已收媒体。不会删除正在使用的草稿；上次退出遗留的草稿会在下次启动时清理。",
      freed: (size) => `已释放 ${size}`,
      partial: (size) => `已释放 ${size}，部分缓存未能清理，请稍后重试。`,
      skipped: (count) => `有 ${count} 个文件正在使用，未清理`,
      failed: "清理失败，请稍后重试",
      cacheNote: "只包含可再生成的文件。消息、媒体和密钥不受影响。",
      approx: (size) => `约 ${size}`,
      statsUnavailable: "无法读取",
    },
  },
};

export const STRINGS: Record<Locale, Strings> = {
  en,
  "zh-Hans": zhHans,
};

/** Copy consumed by the staged media-send status line. */
export interface MediaSendCopy {
  mediaEncrypting: string;
  mediaUploadedWaiting: string;
  mediaUploading: string;
}

export type MediaSendStage = "encrypting" | "uploading" | null;

/**
 * The shell reports three stages: encrypting (no byte callback), uploading
 * (the network leg also has no byte callback) and the completed upload
 * waiting for confirmation (progress 1 with no stage). No percentage is ever
 * shown: the only fraction that exists is the encryption byte count, and
 * reading its `last_done == total` as "uploaded" would be a lie.
 *
 * Returns null before the first stage arrives so the caller keeps its own
 * fallback copy.
 */
export function mediaSendLabel(
  stage: MediaSendStage,
  progress: number | null,
  copy: MediaSendCopy,
): string | null {
  if (stage === "encrypting") {
    return copy.mediaEncrypting;
  }
  if (stage === "uploading") {
    return copy.mediaUploading;
  }
  if (progress !== null && progress >= 1) {
    return copy.mediaUploadedWaiting;
  }
  return null;
}
