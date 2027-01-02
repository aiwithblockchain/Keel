import { useEffect, useRef, useState } from "react";

import type { ProfileGetResponse } from "@keel/contracts";

import { AddressQr } from "./AddressQr.tsx";
import { AvatarImage } from "./AvatarImage.tsx";
import { displayAddress, peerTitle } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { BackIcon } from "./NavIcons.tsx";
import { usePlatform } from "./PlatformProvider.tsx";
import { qrImageFileName, qrPngBase64 } from "./qrImage.ts";
import { copyAddressText } from "./settingsAddress.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * My info: a full-screen Chats subpage with the user's identity card
 * (avatar, nickname, selectable address and QR) and Copy address / Save QR
 * actions below it.
 */
export function ShareAddressScreen({
  t,
  core,
  ownAddress,
  onBack,
}: {
  t: Strings;
  core: Pick<VaultCoreClient, "addressValidate" | "profileGet">;
  ownAddress: string | null;
  onBack: () => void;
}) {
  const platform = usePlatform();
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  });
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        onBackRef.current();
        return true;
      }),
    [platform],
  );

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [profile, setProfile] = useState<ProfileGetResponse | null>(null);
  useEffect(() => {
    let alive = true;
    void core
      .profileGet()
      .then((next) => {
        if (alive) {
          setProfile(next);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [core]);

  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!notice) {
      return;
    }
    const timer = setTimeout(() => setNotice(""), 2400);
    return () => clearTimeout(timer);
  }, [notice]);

  async function copyAddress() {
    if (!ownAddress) {
      return;
    }
    const outcome = await copyAddressText(ownAddress);
    if (mounted.current) {
      setNotice(
        outcome === "copied"
          ? t.settings.address.copied
          : t.settings.address.copyFailed,
      );
    }
  }

  async function saveQr() {
    if (!ownAddress || saving) {
      return;
    }
    setSaving(true);
    let saved = false;
    const pngBase64 = qrPngBase64(ownAddress);
    if (pngBase64 && typeof platform.saveImageToGallery === "function") {
      try {
        saved =
          (await platform.saveImageToGallery(
            pngBase64,
            qrImageFileName(ownAddress),
          )) === true;
      } catch {
        saved = false;
      }
    }
    if (mounted.current) {
      setSaving(false);
      setNotice(saved ? t.shareAddress.saved : t.shareAddress.saveFailed);
    }
  }

  return (
    <div className="page my-info-page">
      <div className="chats-head">
        <button
          className="icon-btn"
          type="button"
          aria-label={t.back}
          data-native-action="back"
          onClick={onBack}
        >
          <BackIcon />
        </button>
        <h1>{t.shareAddress.title}</h1>
      </div>
      <div className="content my-info">
        {ownAddress ? (
          <div className="my-info-card">
            <AvatarImage
              id={profile?.effectiveAvatarId ?? 0}
              className="my-info-avatar"
              width={56}
              height={56}
              decoding="async"
            />
            <p className="my-info-name">
              {peerTitle(profile?.nickname, ownAddress)}
            </p>
            <p className="my-info-label">{t.shareAddress.addressLabel}</p>
            <p className="my-info-address mono">
              {displayAddress(ownAddress)}
            </p>
            <div className="qr-frame my-info-qr" aria-hidden="true">
              <AddressQr value={ownAddress} />
            </div>
            <p className="my-info-lede">{t.shareAddress.lede}</p>
          </div>
        ) : (
          <p className="hint my-info-loading" role="status">
            {t.profile.loading}
          </p>
        )}
        <div className="my-info-actions">
          <button
            className="primary"
            type="button"
            disabled={!ownAddress}
            onClick={() => void copyAddress()}
          >
            {t.shareAddress.copyAddress}
          </button>
          <button
            className="secondary"
            type="button"
            disabled={!ownAddress || saving}
            onClick={() => void saveQr()}
          >
            {t.shareAddress.save}
          </button>
        </div>
        <p className="hint my-info-status" role="status" aria-live="polite">
          {notice}
        </p>
      </div>
    </div>
  );
}
