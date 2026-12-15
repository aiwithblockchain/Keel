/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

/**
 * CFBundleVersion read from Info.plist by vite.config.ts at bundle time
 * (undefined when the plist is missing or unparsable).
 */
declare const __APP_BUILD__: string | undefined;

/**
 * Build-time demo-package switch (vite.config.ts define). Set only when the
 * shell is built with KEEL_DEMO=1; unset builds compile to the literal false.
 */
declare const __KEEL_DEMO__: boolean;
