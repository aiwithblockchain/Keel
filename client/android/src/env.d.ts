/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

/**
 * Android build number resolved by vite.config.ts at bundle time: the Gradle
 * versionCode when tauri.properties matches tauri.conf.json, else derived from
 * the config version (undefined when the config cannot be read).
 */
declare const __APP_BUILD__: string | undefined;

declare const __KEEL_DEMO__: boolean;
