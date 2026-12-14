import { useEffect, useState, type ComponentPropsWithoutRef } from "react";

import { AVATAR_POOL_SIZE } from "./avatar.ts";
import { avatarUrl } from "./avatarAssets.ts";

/**
 * Avatar image with a neutral placeholder. Any id the renderer cannot use —
 * non-integer, out of the fixed pool, or without a bundled file — renders an
 * empty neutral tile instead of a broken image. The effective id is unchanged,
 * so derivation and selection stay authoritative; pages never clamp.
 */
export function AvatarImage({
  id,
  className,
  ...rest
}: {
  id: number;
} & Omit<ComponentPropsWithoutRef<"img">, "src" | "id" | "onError" | "alt">) {
  const [failed, setFailed] = useState(false);
  // A new id gets a fresh chance to load; only this id's failure sticks.
  useEffect(() => {
    setFailed(false);
  }, [id]);
  const url =
    Number.isInteger(id) && id >= 0 && id < AVATAR_POOL_SIZE
      ? avatarUrl(id)
      : "";
  // An empty src never fires `error` in most browsers, so check it up front.
  if (failed || !url) {
    return (
      <span
        className={`avatar-placeholder${className ? ` ${className}` : ""}`}
        aria-hidden="true"
      />
    );
  }
  return (
    <img
      {...rest}
      className={className}
      src={url}
      alt=""
      onError={() => setFailed(true)}
    />
  );
}
