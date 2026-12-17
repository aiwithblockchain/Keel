import { readFileSync } from "node:fs";

/**
 * Parses CFBundleVersion from an Info.plist. A missing, empty or unexpanded
 * Xcode placeholder (`$(...)`) fails closed as undefined so About falls back
 * to the plain marketing version instead of showing a made-up build.
 */
export function parseAppBuild(plist: string): string | undefined {
  const match = plist.match(
    /<key>CFBundleVersion<\/key>\s*<string>([^<]*)<\/string>/,
  );
  const value = match?.[1]?.trim();
  return value && !value.includes("$(") ? value : undefined;
}

export function readAppBuild(path: string): string | undefined {
  try {
    return parseAppBuild(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
