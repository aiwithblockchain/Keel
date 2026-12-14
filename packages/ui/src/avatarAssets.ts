import emojiManifest from "../assets/avatars/emoji/manifest.json";
import sceneryManifest from "../assets/avatars/scenery/manifest.json";

import { AVATAR_POOL_SIZE } from "./avatar.ts";
import { emojiIdOf, sceneryIdOf } from "./avatarManifest.ts";

export { emojiIdOf, sceneryIdOf } from "./avatarManifest.ts";

/**
 * Avatar artwork is bundled as hashed asset URLs. The manifests only decide
 * which ids have a file and what each is called: `emoji/001.webp` → 0,
 * `scenery/s001.webp` → 96. Entries outside the fixed pool are ignored, and
 * ids without a bundled file render the neutral placeholder. Tests scan the
 * folders instead, because `import.meta.glob` only exists under Vite.
 */
interface AvatarManifestEntry {
  id: string;
  file: string;
  /** Emoji manifests name the glyph here; scenery manifests use `title`. */
  emoji?: string;
  title?: string;
}

const emojiModules = import.meta.glob("../assets/avatars/emoji/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

const sceneryModules = import.meta.glob("../assets/avatars/scenery/*.webp", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

function urlTable(
  dir: string,
  modules: Record<string, string>,
  entries: AvatarManifestEntry[],
  idOf: (manifestId: string) => number | null,
): Map<number, string> {
  const table = new Map<number, string>();
  for (const entry of entries) {
    const id = idOf(entry.id);
    const url = modules[`${dir}${entry.file}`];
    if (id === null || id < 0 || id >= AVATAR_POOL_SIZE || url === undefined) {
      continue;
    }
    table.set(id, url);
  }
  return table;
}

function nameTable(
  entries: AvatarManifestEntry[],
  idOf: (manifestId: string) => number | null,
  pick: (entry: AvatarManifestEntry) => string | undefined,
): Map<number, string> {
  const table = new Map<number, string>();
  for (const entry of entries) {
    const id = idOf(entry.id);
    const name = pick(entry);
    if (id === null || id < 0 || id >= AVATAR_POOL_SIZE || !name) {
      continue;
    }
    table.set(id, name);
  }
  return table;
}

const EMOJI_URLS = urlTable(
  "../assets/avatars/emoji/",
  emojiModules,
  emojiManifest as AvatarManifestEntry[],
  emojiIdOf,
);

const SCENERY_URLS = urlTable(
  "../assets/avatars/scenery/",
  sceneryModules,
  sceneryManifest as AvatarManifestEntry[],
  sceneryIdOf,
);

const EMOJI_NAMES = nameTable(
  emojiManifest as AvatarManifestEntry[],
  emojiIdOf,
  (entry) => entry.emoji,
);

const SCENERY_NAMES = nameTable(
  sceneryManifest as AvatarManifestEntry[],
  sceneryIdOf,
  (entry) => entry.title,
);

/** Asset URL for an avatar id; empty when the manifest has no bundled file. */
export function avatarUrl(id: number): string {
  if (!Number.isInteger(id) || id < 0) {
    return "";
  }
  return EMOJI_URLS.get(id) ?? SCENERY_URLS.get(id) ?? "";
}

/** Manifest name for an avatar id (emoji glyph name or scenery title). */
export function avatarName(id: number): string {
  if (!Number.isInteger(id) || id < 0) {
    return "";
  }
  return EMOJI_NAMES.get(id) ?? SCENERY_NAMES.get(id) ?? "";
}
