import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import type { Strings } from "./i18n.ts";
import type { LibraryAlbum, LibraryPhoto, MediaAdapter } from "./media.ts";
import {
  isLibraryForbidden,
  selectionLabel,
  selectionOrder,
  toggleLibrarySelection,
} from "./photoPicker.ts";

/** Grid pages load in batches; the list is virtual-free and appends on scroll. */
const PAGE_SIZE = 60;

export interface PhotoPickerSendOutcome {
  /** True closes the sheet (send accepted or the flow handed off). */
  close: boolean;
  /** Inline error kept above the bottom bar while the sheet stays open. */
  error?: string;
}

type PickerStatus = "loading" | "ready" | "forbidden" | "failed";
type PickerView = "grid" | "albums" | "preview";

export interface PhotoPickerSheetProps {
  media: MediaAdapter;
  t: Strings;
  onClose: () => void;
  onSend: (
    ids: string[],
    original: boolean,
  ) => Promise<PhotoPickerSendOutcome>;
  onOpenSettings: () => void;
  /** Escape/back handler: steps preview/albums/fullscreen back first. */
  backRef?: RefObject<(() => boolean) | null>;
}

export function PhotoPickerSheet({
  media,
  t,
  onClose,
  onSend,
  onOpenSettings,
  backRef,
}: PhotoPickerSheetProps) {
  const [albums, setAlbums] = useState<LibraryAlbum[]>([]);
  const [albumId, setAlbumId] = useState("");
  const [photos, setPhotos] = useState<LibraryPhoto[]>([]);
  const [recentsTotal, setRecentsTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [status, setStatus] = useState<PickerStatus>("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [view, setView] = useState<PickerView>("grid");
  const [fullscreen, setFullscreen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [original, setOriginal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState("");
  const [notice, setNotice] = useState("");
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewPaths, setPreviewPaths] = useState<Record<string, string>>({});

  const aliveRef = useRef(true);
  const loadSeqRef = useRef(0);
  const albumsRef = useRef<LibraryAlbum[] | null>(null);
  const albumIdRef = useRef("");
  const photosRef = useRef<LibraryPhoto[]>([]);
  const selectedRef = useRef<string[]>([]);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swipeRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    photosRef.current = photos;
  }, [photos]);

  useEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  useEffect(() => {
    if (!backRef) {
      return;
    }
    backRef.current = () => {
      if (view === "preview" || view === "albums") {
        setView("grid");
        return true;
      }
      if (fullscreen) {
        setFullscreen(false);
        return true;
      }
      return false;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, fullscreen, view]);

  const loadAlbum = useCallback(
    async (nextAlbumId: string) => {
      const seq = ++loadSeqRef.current;
      albumIdRef.current = nextAlbumId;
      setAlbumId(nextAlbumId);
      setStatus("loading");
      setPhotos([]);
      setHasMore(false);
      setSendError("");
      try {
        if (albumsRef.current === null) {
          const list = await media.libraryAlbums!();
          if (!aliveRef.current || seq !== loadSeqRef.current) {
            return;
          }
          albumsRef.current = list;
          setAlbums(list);
        }
        const page = await media.libraryPhotos!(nextAlbumId, 0, PAGE_SIZE);
        if (!aliveRef.current || seq !== loadSeqRef.current) {
          return;
        }
        setPhotos(page.items);
        if (nextAlbumId === "") {
          setRecentsTotal(page.total);
        }
        setHasMore(page.hasMore);
        setStatus("ready");
      } catch (failure) {
        if (!aliveRef.current || seq !== loadSeqRef.current) {
          return;
        }
        setStatus(isLibraryForbidden(failure) ? "forbidden" : "failed");
      }
    },
    [media],
  );

  useEffect(() => {
    void loadAlbum("");
  }, [loadAlbum]);

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || status !== "ready") {
      return;
    }
    const seq = loadSeqRef.current;
    setLoadingMore(true);
    try {
      const page = await media.libraryPhotos!(
        albumIdRef.current,
        photosRef.current.length,
        PAGE_SIZE,
      );
      if (!aliveRef.current || seq !== loadSeqRef.current) {
        return;
      }
      setPhotos((current) => [...current, ...page.items]);
      setHasMore(page.hasMore);
    } catch {
      // A failed next page keeps what is already on screen; scrolling retries.
    } finally {
      if (aliveRef.current) {
        setLoadingMore(false);
      }
    }
  }, [hasMore, loadingMore, media, status]);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = setTimeout(() => setNotice(""), 2000);
  }, []);

  const togglePhoto = useCallback(
    (id: string) => {
      const result = toggleLibrarySelection(selectedRef.current, id);
      if (result.limited) {
        showNotice(t.media.pick.max);
        return;
      }
      selectedRef.current = result.selected;
      setSelected(result.selected);
    },
    [showNotice, t.media.pick.max],
  );

  const previewPhoto = photos[previewIndex] ?? null;

  useEffect(() => {
    if (view !== "preview" || !previewPhoto || previewPaths[previewPhoto.id]) {
      return;
    }
    const id = previewPhoto.id;
    let cancelled = false;
    void media
      .libraryPreview!(id)
      .then((path) => {
        if (!cancelled && aliveRef.current) {
          setPreviewPaths((current) => ({ ...current, [id]: path }));
        }
      })
      .catch(() => {
        // The grid thumbnail stays as the preview fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [media, previewPaths, previewPhoto, view]);

  async function handleSend() {
    if (busy || selectedRef.current.length === 0) {
      return;
    }
    setBusy(true);
    setSendError("");
    try {
      const outcome = await onSend(selectedRef.current, original);
      if (!aliveRef.current) {
        return;
      }
      if (outcome.error) {
        setSendError(outcome.error);
      }
      if (outcome.close) {
        onClose();
      }
    } catch {
      if (aliveRef.current) {
        setSendError(t.chat.attachFailed);
      }
    } finally {
      if (aliveRef.current) {
        setBusy(false);
      }
    }
  }

  function openPreviewAt(index: number) {
    if (photos.length === 0) {
      return;
    }
    setPreviewIndex(Math.min(Math.max(0, index), photos.length - 1));
    setView("preview");
  }

  function openSelectedPreview() {
    const first = selected[0];
    const index = first ? photos.findIndex((photo) => photo.id === first) : -1;
    openPreviewAt(index >= 0 ? index : 0);
  }

  function stepPreview(delta: number) {
    setPreviewIndex((current) =>
      Math.min(Math.max(0, current + delta), Math.max(0, photos.length - 1)),
    );
  }

  function onPreviewPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    swipeRef.current = { x: event.clientX, y: event.clientY };
  }

  function onPreviewPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const start = swipeRef.current;
    swipeRef.current = null;
    if (!start) {
      return;
    }
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) {
      return;
    }
    stepPreview(dx < 0 ? 1 : -1);
  }

  function chooseAlbum(next: string) {
    setView("grid");
    if (next !== albumIdRef.current) {
      void loadAlbum(next);
    }
  }

  const albumName =
    albumId === ""
      ? t.photoPicker.recents
      : (albums.find((album) => album.id === albumId)?.name ??
        t.photoPicker.recents);
  const selectedCount = selected.length;
  const busyLabel = busy ? t.photoPicker.sending : null;
  const alert = sendError || notice;

  if (view === "preview" && previewPhoto) {
    const previewId = previewPhoto.id;
    const isSelected = selected.includes(previewId);
    const source = previewPaths[previewId] ?? previewPhoto.thumbPath;
    return (
      <div
        className="photo-picker-preview"
        role="dialog"
        aria-modal="true"
        aria-label={t.photoPicker.preview}
      >
        <header className="photo-picker-preview-head">
          <button
            className="photo-picker-icon-btn"
            type="button"
            aria-label={t.back}
            onClick={() => setView("grid")}
          >
            <BackChevronIcon />
          </button>
          <span
            className="photo-picker-preview-position"
            aria-label={t.photoPicker.previewPosition(
              previewIndex + 1,
              photos.length,
            )}
          >
            {previewIndex + 1} / {photos.length}
          </span>
          <span className="photo-picker-icon-btn" aria-hidden="true" />
        </header>
        <div
          className="photo-picker-preview-stage"
          onPointerDown={onPreviewPointerDown}
          onPointerUp={onPreviewPointerUp}
        >
          {source ? (
            <img
              className="photo-picker-preview-image"
              src={media.displayUrl(source)}
              alt=""
              draggable={false}
            />
          ) : null}
        </div>
        <footer className="photo-picker-foot photo-picker-preview-foot">
          {alert ? (
            <p className="photo-picker-alert" role="alert">
              {alert}
            </p>
          ) : null}
          <div className="photo-picker-foot-row">
            <button
              className="photo-picker-preview-toggle"
              type="button"
              aria-label={
                isSelected
                  ? t.photoPicker.deselectAria
                  : t.photoPicker.selectAria
              }
              aria-pressed={isSelected}
              onClick={() => togglePhoto(previewId)}
            >
              <span
                className={`photo-picker-check${isSelected ? " selected" : ""}`}
                aria-hidden="true"
              >
                {isSelected ? <CheckIcon /> : null}
              </span>
            </button>
            <button
              className="photo-picker-original"
              type="button"
              role="checkbox"
              aria-checked={original}
              onClick={() => setOriginal((value) => !value)}
            >
              <span
                className={`photo-picker-radio${original ? " checked" : ""}`}
                aria-hidden="true"
              >
                {original ? <CheckIcon /> : null}
              </span>
              {t.photoPicker.original}
            </button>
            <button
              className="photo-picker-send"
              type="button"
              disabled={selectedCount === 0 || busy}
              onClick={() => void handleSend()}
            >
              {busyLabel ?? selectionLabel(t.photoPicker.send, selectedCount)}
            </button>
          </div>
        </footer>
      </div>
    );
  }

  return (
    <div
      className={`sheet-wrap photo-picker-wrap${fullscreen ? " fullscreen" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="photo-picker-title"
    >
      <div
        className={`sheet photo-picker-sheet${fullscreen ? " fullscreen" : ""}`}
      >
        <header className="photo-picker-head">
          <button
            className="photo-picker-icon-btn"
            type="button"
            aria-label={view === "albums" ? t.back : t.close}
            onClick={() => {
              if (view === "albums") {
                setView("grid");
              } else {
                onClose();
              }
            }}
          >
            {view === "albums" ? <BackChevronIcon /> : <CloseIcon />}
          </button>
          <h2 id="photo-picker-title" className="photo-picker-title">
            {view === "albums" ? t.photoPicker.albums : albumName}
          </h2>
          {view === "grid" ? (
            <div className="photo-picker-head-actions">
              <button
                className="photo-picker-icon-btn"
                type="button"
                aria-label={t.photoPicker.switchAlbumAria}
                onClick={() => setView("albums")}
              >
                <AlbumIcon />
              </button>
              {!fullscreen ? (
                <button
                  className="photo-picker-icon-btn"
                  type="button"
                  aria-label={t.photoPicker.expandAria}
                  onClick={() => setFullscreen(true)}
                >
                  <ExpandIcon />
                </button>
              ) : null}
            </div>
          ) : (
            <span className="photo-picker-head-spacer" aria-hidden="true" />
          )}
        </header>

        {view === "albums" ? (
          <div className="photo-picker-albums" role="list">
            <button
              className={`photo-picker-album${albumId === "" ? " current" : ""}`}
              type="button"
              role="listitem"
              onClick={() => chooseAlbum("")}
            >
              <span className="photo-picker-album-name">
                {t.photoPicker.recents}
              </span>
              <span className="photo-picker-album-count">{recentsTotal}</span>
            </button>
            {albums.map((album) => (
              <button
                key={album.id}
                className={`photo-picker-album${albumId === album.id ? " current" : ""}`}
                type="button"
                role="listitem"
                onClick={() => chooseAlbum(album.id)}
              >
                <span className="photo-picker-album-name">{album.name}</span>
                <span className="photo-picker-album-count">{album.count}</span>
              </button>
            ))}
          </div>
        ) : status === "loading" ? (
          <div className="photo-picker-status" role="status">
            <p>{t.photoPicker.loading}</p>
          </div>
        ) : status === "forbidden" ? (
          <div className="photo-picker-status" role="alert">
            <strong>{t.photoPicker.forbiddenTitle}</strong>
            <p>{t.photoPicker.forbiddenBody}</p>
            <div className="photo-picker-status-actions">
              <button
                className="primary"
                type="button"
                onClick={onOpenSettings}
              >
                {t.chat.openSettings}
              </button>
              <button
                className="secondary"
                type="button"
                onClick={() => void loadAlbum(albumIdRef.current)}
              >
                {t.retry}
              </button>
            </div>
          </div>
        ) : status === "failed" ? (
          <div className="photo-picker-status" role="alert">
            <p>{t.photoPicker.loadFailed}</p>
            <div className="photo-picker-status-actions">
              <button
                className="secondary"
                type="button"
                onClick={() => void loadAlbum(albumIdRef.current)}
              >
                {t.retry}
              </button>
            </div>
          </div>
        ) : photos.length === 0 ? (
          <div className="photo-picker-status" role="status">
            <p>{t.photoPicker.empty}</p>
          </div>
        ) : (
          <div
            className="photo-picker-grid"
            onScroll={(event) => {
              const grid = event.currentTarget;
              if (
                grid.scrollTop + grid.clientHeight >=
                grid.scrollHeight - 400
              ) {
                void loadMore();
              }
            }}
          >
            {photos.map((photo, index) => {
              const order = selectionOrder(selected, photo.id);
              const isSelected = order > 0;
              return (
                <div
                  key={photo.id}
                  className={`photo-picker-tile${isSelected ? " selected" : ""}`}
                >
                  <button
                    className="photo-picker-tile-open"
                    type="button"
                    aria-label={t.photoPicker.viewPhotoAria}
                    onClick={() => openPreviewAt(index)}
                  >
                    {photo.thumbPath ? (
                      <img
                        src={media.displayUrl(photo.thumbPath)}
                        alt=""
                        loading="lazy"
                        draggable={false}
                      />
                    ) : null}
                  </button>
                  {isSelected ? (
                    <span className="photo-picker-order" aria-hidden="true">
                      {order}
                    </span>
                  ) : null}
                  <button
                    className="photo-picker-check-btn"
                    type="button"
                    aria-label={
                      isSelected
                        ? t.photoPicker.deselectAria
                        : t.photoPicker.selectAria
                    }
                    aria-pressed={isSelected}
                    onClick={() => togglePhoto(photo.id)}
                  >
                    <span
                      className={`photo-picker-check${isSelected ? " selected" : ""}`}
                      aria-hidden="true"
                    >
                      {isSelected ? <CheckIcon /> : null}
                    </span>
                  </button>
                </div>
              );
            })}
            {loadingMore ? (
              <div className="photo-picker-more" role="status">
                {t.photoPicker.loading}
              </div>
            ) : null}
          </div>
        )}

        {view === "grid" && status === "ready" ? (
          <footer className="photo-picker-foot">
            {alert ? (
              <p className="photo-picker-alert" role="alert">
                {alert}
              </p>
            ) : null}
            <div className="photo-picker-foot-row">
              <button
                className="photo-picker-preview-btn"
                type="button"
                disabled={selectedCount === 0 || busy}
                onClick={openSelectedPreview}
              >
                {selectionLabel(t.photoPicker.preview, selectedCount)}
              </button>
              <button
                className="photo-picker-original"
                type="button"
                role="checkbox"
                aria-checked={original}
                onClick={() => setOriginal((value) => !value)}
              >
                <span
                  className={`photo-picker-radio${original ? " checked" : ""}`}
                  aria-hidden="true"
                >
                  {original ? <CheckIcon /> : null}
                </span>
                {t.photoPicker.original}
              </button>
              <button
                className="photo-picker-send"
                type="button"
                disabled={selectedCount === 0 || busy}
                onClick={() => void handleSend()}
              >
                {busyLabel ?? selectionLabel(t.photoPicker.send, selectedCount)}
              </button>
            </div>
          </footer>
        ) : null}
      </div>
    </div>
  );
}

function CheckIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    >
      <path d="M6 6l12 12" />
      <path d="M18 6L6 18" />
    </svg>
  );
}

function BackChevronIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

function AlbumIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="4" y="8" width="16" height="12" rx="2" />
      <path d="M6.5 8V6a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 9V4h5" />
      <path d="M20 9V4h-5" />
      <path d="M4 15v5h5" />
      <path d="M20 15v5h-5" />
    </svg>
  );
}
