import { useEffect, useRef, useState } from "react";

import { AddressQr } from "./AddressQr.tsx";
import { displayAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { copyAddressText } from "./settingsAddress.ts";

/**
 * The user's own QR, selectable address and copy action, shared by New chat
 * and the Share your address page.
 */
export function ShareAddressCard({
  t,
  address,
  copyDisabled = false,
}: {
  t: Strings;
  address: string;
  copyDisabled?: boolean;
}) {
  const [copyNotice, setCopyNotice] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copyNotice) {
      return;
    }
    const timer = setTimeout(() => setCopyNotice(""), 2400);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  async function copyAddress() {
    if (copyDisabled) {
      return;
    }
    const outcome = await copyAddressText(address);
    if (mounted.current) {
      setCopyNotice(
        outcome === "copied"
          ? t.settings.address.copied
          : t.settings.address.copyFailed,
      );
    }
  }

  return (
    <div className="new-chat-share-card">
      <div className="qr-frame new-chat-share-qr" aria-hidden="true">
        <AddressQr value={address} />
      </div>
      <p className="new-chat-share-title">{t.newChat.addressLabel}</p>
      <p className="new-chat-share-address mono">{displayAddress(address)}</p>
      <button
        className="secondary new-chat-copy"
        type="button"
        disabled={copyDisabled}
        onClick={() => void copyAddress()}
      >
        {t.settings.address.copy}
      </button>
      <p className="hint new-chat-copy-notice" role="status" aria-live="polite">
        {copyNotice}
      </p>
    </div>
  );
}
