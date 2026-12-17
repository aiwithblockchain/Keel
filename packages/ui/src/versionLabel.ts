/**
 * About › Version value. A missing or blank host build number falls back to
 * the plain marketing version rather than showing an empty or invented build.
 */
export function formatVersionLabel(
  appVersion: string,
  appBuild?: string,
): string {
  const build = appBuild?.trim();
  return build ? `${appVersion} (${build})` : appVersion;
}
