// Stamps the messaging base URL into `src-tauri/Info.ios.plist`, which the
// Tauri iOS build merges into the app bundle. The shell reads
// `KeelMessagingBaseURL` back from the bundle and fails closed when the entry
// is missing (release) or invalid.
//
// The generated plist is gitignored; running this script repeatedly yields the
// same file. Debug builds default to the simulator host loopback, release
// builds only stamp an explicit KEEL_MESSAGING_BASE_URL.
import { writeFileSync } from "node:fs";

const DEBUG_DEFAULT = "http://127.0.0.1:8787";
const debug = process.argv.includes("--debug");
const configured =
  process.env.KEEL_MESSAGING_BASE_URL ?? (debug ? DEBUG_DEFAULT : undefined);

const escapeXml = (text) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const entry = configured
  ? `\t<key>KeelMessagingBaseURL</key>\n\t<string>${escapeXml(configured)}</string>\n`
  : "";

const plist =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
  '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0">\n' +
  "<dict>\n" +
  entry +
  "</dict>\n" +
  "</plist>\n";

const target = new URL("../src-tauri/Info.ios.plist", import.meta.url);
writeFileSync(target, plist);
console.log(
  configured
    ? `stamped KeelMessagingBaseURL=${configured}`
    : "stamped Info.ios.plist without KeelMessagingBaseURL",
);
