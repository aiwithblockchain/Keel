/**
 * Derives the display-only About build number from the marketing version,
 * matching Android's formula: major×1_000_000 + minor×1_000 + patch.
 *
 * A malformed version (missing/extra segments, suffix, v-prefix, non-numeric
 * or out-of-safe-integer parts/result) fails closed as undefined so About
 * falls back to the plain version. This never reads Info.plist: iOS keeps its
 * timestamp bundle version for App Store Connect.
 */
export function derivedBuild(version: string): string | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    return undefined;
  }
  const build = major * 1_000_000 + minor * 1_000 + patch;
  return Number.isSafeInteger(build) ? String(build) : undefined;
}
