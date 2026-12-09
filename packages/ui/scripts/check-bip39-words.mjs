// Verifies that packages/ui/src/bip39Words.ts still matches the English
// wordlist of the Rust `bip39` crate pinned by keel-core's Cargo.lock.
//
// Usage: node packages/ui/scripts/check-bip39-words.mjs
// Exits 1 with the first differing position, or with the cargo-fetch hint when
// the crate source is not available locally.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadCrateWordlist, REPO_ROOT } from "./bip39-crate.mjs";

const UI_WORDLIST = join(REPO_ROOT, "packages", "ui", "src", "bip39Words.ts");

const crate = loadCrateWordlist();
if (!crate) {
  console.error(
    "FAIL: could not find the bip39 crate source in the cargo registry; " +
      "run `cargo fetch` (or `cargo check`) once and retry.",
  );
  process.exit(1);
}

const source = readFileSync(UI_WORDLIST, "utf8");
const uiWords = [...source.matchAll(/^  "([a-z]+)",$/gm)].map(
  (match) => match[1],
);

if (uiWords.length !== crate.words.length) {
  console.error(
    `FAIL: UI wordlist has ${uiWords.length} words, crate has ${crate.words.length}`,
  );
  process.exit(1);
}

for (let index = 0; index < crate.words.length; index += 1) {
  if (uiWords[index] !== crate.words[index]) {
    console.error(
      `FAIL: word ${index + 1} differs: UI "${uiWords[index]}" vs ` +
        `crate "${crate.words[index]}" (bip39 ${crate.version})`,
    );
    process.exit(1);
  }
}

console.log(
  `OK: ${uiWords.length} words match bip39 ${crate.version} (${crate.path})`,
);
