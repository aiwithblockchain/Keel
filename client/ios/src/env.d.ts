/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

/**
 * Build-time demo-package switch (vite.config.ts define). Set only when the
 * shell is built with KEEL_DEMO=1; unset builds compile to the literal false.
 */
declare const __KEEL_DEMO__: boolean;
