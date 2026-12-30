/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

/**
 * Display build number derived from the marketing version by vite.config.ts
 * (major×1_000_000 + minor×1_000 + patch, matching Android; undefined when
 * the version is malformed). Not the Info.plist CFBundleVersion.
 */
declare const __APP_BUILD__: string | undefined;

/**
 * Build-time demo-package switch (vite.config.ts define). Set only when the
 * shell is built with KEEL_DEMO=1; unset builds compile to the literal false.
 */
declare const __KEEL_DEMO__: boolean;

/**
 * StoreKit product ids from vite.config.ts define (same build env as the Rust
 * shell). Unset builds use the final App Store Connect ids.
 */
declare const __MEMBERSHIP_QUARTERLY_PRODUCT_ID__: string;
declare const __MEMBERSHIP_ANNUAL_PRODUCT_ID__: string;
