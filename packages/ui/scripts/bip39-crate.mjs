// Locates the English wordlist of the Rust `bip39` crate that keel-core uses
// (the version is pinned in the repository's Cargo.lock) and returns its 2048
// words. Shared by the consistency script and the wordlist test.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);

export function bip39VersionFromLock(repoRoot = REPO_ROOT) {
  const lock = readFileSync(join(repoRoot, "Cargo.lock"), "utf8");
  const block = lock.match(/\[\[package\]\]\nname = "bip39"\nversion = "([^"]+)"/);
  return block ? block[1] : null;
}

/**
 * Returns { version, path, words } for the crate's english.rs, or null when
 * the source is not on this machine (a `cargo fetch` has not run in this
 * user's cargo home).
 */
export function loadCrateWordlist(repoRoot = REPO_ROOT) {
  const version = bip39VersionFromLock(repoRoot);
  if (!version) {
    return null;
  }
  const registryRoot = join(
    process.env.CARGO_HOME || join(homedir(), ".cargo"),
    "registry",
    "src",
  );
  if (!existsSync(registryRoot)) {
    return null;
  }
  for (const index of readdirSync(registryRoot)) {
    const path = join(
      registryRoot,
      index,
      `bip39-${version}`,
      "src",
      "language",
      "english.rs",
    );
    if (!existsSync(path)) {
      continue;
    }
    const source = readFileSync(path, "utf8");
    const words = [...source.matchAll(/^\t"([a-z]+)",?$/gm)].map(
      (match) => match[1],
    );
    if (words.length !== 2048) {
      throw new Error(
        `expected 2048 words in ${path}, found ${words.length}`,
      );
    }
    return { version, path, words };
  }
  return null;
}
