import { useEffect, useRef, useState } from "react";

import type { ProfileGetResponse } from "@keel/contracts";

import { AddressQr } from "./AddressQr.tsx";
import { AvatarImage } from "./AvatarImage.tsx";
import { peerTitle } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { BackIcon, CopyIcon, SaveImageIcon, ScanFrameIcon } from "./NavIcons.tsx";
import { usePlatform } from "./PlatformProvider.tsx";
import { qrImageFileName, qrPngBase64 } from "./qrImage.ts";
import { scanEntryAvailable } from "./scan.ts";
import { copyAddressText } from "./settingsAddress.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Share your address: a full-screen Chats subpage with the user's identity
 * card (avatar, nickname, address and QR) centred on screen and round
 * Scan / Copy / Save QR actions on the tab-bar line.
 */
export function ShareAddressScreen({
  t,
  core,
  ownAddress,
  onBack,
  onScanRequest,
}: {
  t: Strings;
  core: Pick<VaultCoreClient, "addressValidate" | "profileGet">;
  ownAddress: string | null;
  onBack: () => void;
  onScanRequest?: () => void;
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

  const [scanEntry, setScanEntry] = useState(false);
  useEffect(() => {
    let alive = true;
    void scanEntryAvailable(platform, core).then((available) => {
      if (alive && available) {
        setScanEntry(true);
      }
    });
    return () => {
      alive = false;
    };
  }, [platform, core]);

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
    <div className="page share-address-page">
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
      <div className="content share-address">
        {ownAddress ? (
          <div className="share-address-card">
            <AvatarImage
              id={profile?.effectiveAvatarId ?? 0}
              className="share-address-avatar"
              width={56}
              height={56}
              decoding="async"
            />
            <p className="share-address-name">
              {peerTitle(profile?.nickname, ownAddress)}
            </p>
            <p className="share-address-address mono">{ownAddress}</p>
            <div
              className="qr-frame new-chat-share-qr share-address-qr"
              aria-hidden="true"
            >
              <AddressQr value={ownAddress} />
            </div>
          </div>
        ) : (
          <p className="hint share-address-loading" role="status">
            {t.profile.loading}
          </p>
        )}
      </div>
      <p
        className="hint share-address-notice"
        role="status"
        aria-live="polite"
      >
        {notice}
      </p>
      <div className="share-address-actions">
        {scanEntry ? (
          <button
            className="share-address-action"
            type="button"
            aria-label={t.shareAddress.scan}
            onClick={() => onScanRequest?.()}
          >
            <ScanFrameIcon />
          </button>
        ) : null}
        <button
          className="share-address-action"
          type="button"
          aria-label={t.shareAddress.copy}
          disabled={!ownAddress}
          onClick={() => void copyAddress()}
        >
          <CopyIcon />
        </button>
        <button
          className="share-address-action"
          type="button"
          aria-label={t.shareAddress.save}
          disabled={!ownAddress || saving}
          onClick={() => void saveQr()}
        >
          <SaveImageIcon />
        </button>
      </div>
    </div>
  );
}
