//! System clipboard access: the import screen's Paste button, the mnemonic
//! copy timer, the export page's "clear only if unchanged" timer, and copying
//! a resolved image message to the general pasteboard.
//!
//! Only the explicit Paste read can raise the system "Allow Paste" prompt;
//! the change-count marker and the clears are read-only / write-only
//! operations the system never asks about. Image writes are local-only so the
//! plaintext never syncs through Universal Clipboard.

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path};

use keel_contracts::error::CommandError;

/// Reads the pasteboard as plain text; `None` when there is nothing usable or
/// the platform has no pasteboard.
pub fn read_clipboard_text() -> Option<String> {
    imp::read_clipboard_text()
}

/// Clears the pasteboard after the shared mnemonic copy timer. Best effort:
/// failures are silent because the UI cannot act on them.
pub fn clear_clipboard() {
    imp::clear_clipboard()
}

/// The pasteboard's current change marker (`UIPasteboard.changeCount` as a
/// decimal string on iOS). Read-only, so it never raises the paste prompt.
/// `"0"` means "no trustworthy marker": the host has no pasteboard, or the
/// main-thread block timed out. The UI skips the clear on it, and the shell
/// rejects an empty or `"0"` mark at the `clipboard_clear_if_unchanged`
/// entry — before any change-count compare, without touching the pasteboard.
pub fn clipboard_mark() -> String {
    imp::clipboard_mark()
}

/// Whether `mark` carries enough information to gate a clear. An empty mark
/// or `"0"` is untrusted (host builds, or a timed-out read); a marker taken
/// right after a copy is always at least `1`.
fn mark_is_trustworthy(mark: &str) -> bool {
    !mark.is_empty() && mark != "0"
}

/// Clears the pasteboard only when its change marker still equals `mark`, so
/// the export timer never wipes text the user copied since. Returns whether
/// the pasteboard was cleared; host builds always return `false`. The normal
/// path never passes `"0"`: [`clipboard_mark`] already told the caller to
/// skip, and an empty or `"0"` mark is rejected here outright even when a
/// caller bypasses the UI.
pub fn clipboard_clear_if_unchanged(mark: &str) -> bool {
    if !mark_is_trustworthy(mark) {
        return false;
    }
    imp::clear_if_unchanged(mark)
}

/// Plaintext cap for clipboard images, matching the product 10 MiB limit.
const MAX_CLIPBOARD_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

const JPEG_SIGNATURE: [u8; 3] = [0xFF, 0xD8, 0xFF];
const PNG_SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

/// Only JPEG and PNG are accepted; anything else is an invalid request.
fn normalize_image_mime(raw: &str) -> Option<&'static str> {
    match raw {
        "image/jpeg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        _ => None,
    }
}

fn magic_matches(mime: &str, bytes: &[u8]) -> bool {
    let signature: &[u8] = match mime {
        "image/jpeg" => &JPEG_SIGNATURE,
        "image/png" => &PNG_SIGNATURE,
        _ => return false,
    };
    bytes.starts_with(signature)
}

/// Verifies `<base>/secure/media-tmp/shell` (where `base` is already
/// canonical) component by component as real directories: a symlink anywhere
/// inside the allowed media tree fails closed as invalid input. `Ok(false)`
/// means the tree has not been created (nothing can be copied yet).
fn shell_root_is_real(base: &Path, root: &Path) -> Result<bool, CommandError> {
    let relative = root
        .strip_prefix(base)
        .map_err(|_| crate::error::invalid_input())?;
    let mut current = base.to_path_buf();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(crate::error::invalid_input());
        };
        current.push(name);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(crate::error::invalid_input());
                }
                if !metadata.is_dir() {
                    return Ok(false);
                }
                match std::fs::canonicalize(&current) {
                    Ok(canonical) if canonical == current => {}
                    _ => return Err(crate::error::invalid_input()),
                }
            }
            Err(_) => return Ok(false),
        }
    }
    Ok(true)
}

struct PreparedImage {
    mime: &'static str,
    bytes: Vec<u8>,
}

/// Validates and reads a clipboard image.
///
/// `Err(INVALID_INPUT)` covers malformed requests (unsupported MIME, empty /
/// relative / `..` / out-of-tree / symlinked paths). `Ok(None)` covers a valid
/// request whose file cannot be copied (missing, non-regular, unreadable,
/// empty, over the cap or magic mismatch).
fn prepare_image(
    data_dir: &Path,
    path: &str,
    mime: &str,
) -> Result<Option<PreparedImage>, CommandError> {
    let Some(mime) = normalize_image_mime(mime) else {
        return Err(crate::error::invalid_input());
    };
    if path.is_empty() {
        return Err(crate::error::invalid_input());
    }
    let raw = Path::new(path);
    if !raw.is_absolute() {
        return Err(crate::error::invalid_input());
    }
    let mut components = raw.components();
    if !matches!(components.next(), Some(Component::RootDir)) {
        return Err(crate::error::invalid_input());
    }
    if components.any(|component| !matches!(component, Component::Normal(_))) {
        return Err(crate::error::invalid_input());
    }
    let raw_root = crate::media::shell_root(data_dir);
    let Ok(base) = std::fs::canonicalize(data_dir) else {
        // No app data root yet: only a path shaped under the raw shell root
        // is a valid "nothing to copy", anything else is out of bounds.
        return if raw.starts_with(&raw_root) {
            Ok(None)
        } else {
            Err(crate::error::invalid_input())
        };
    };
    let root_canonical = crate::media::shell_root(&base);
    let relative = match raw.strip_prefix(&raw_root) {
        Ok(relative) => relative,
        Err(_) => raw
            .strip_prefix(&root_canonical)
            .map_err(|_| crate::error::invalid_input())?,
    };
    if relative.as_os_str().is_empty() {
        return Ok(None);
    }
    if !shell_root_is_real(&base, &root_canonical)? {
        return Ok(None);
    }
    let metadata = match std::fs::symlink_metadata(raw) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(None),
    };
    if metadata.file_type().is_symlink() {
        return Err(crate::error::invalid_input());
    }
    if !metadata.is_file() {
        return Ok(None);
    }
    let canonical = match std::fs::canonicalize(raw) {
        Ok(canonical) => canonical,
        Err(_) => return Ok(None),
    };
    // The target must be exactly the canonical root joined with the raw
    // relative path: a symlinked ancestor that leaves (or redirects inside)
    // the allowed tree fails closed.
    if canonical != root_canonical.join(relative) {
        return Err(crate::error::invalid_input());
    }
    if metadata.len() == 0 || metadata.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(None);
    }
    let file = match File::open(&canonical) {
        Ok(file) => file,
        Err(_) => return Ok(None),
    };
    let opened = match file.metadata() {
        Ok(opened) => opened,
        Err(_) => return Ok(None),
    };
    if !opened.is_file() || opened.len() == 0 || opened.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    if file
        .take(MAX_CLIPBOARD_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Ok(None);
    }
    if bytes.is_empty() || bytes.len() as u64 > MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(None);
    }
    if !magic_matches(mime, &bytes) {
        return Ok(None);
    }
    Ok(Some(PreparedImage { mime, bytes }))
}

/// Copies a ready image under `<data_dir>/secure/media-tmp/shell/**` to the
/// system pasteboard, restricted to this device (`localOnly`). Malformed input
/// is `Err(INVALID_INPUT)`; an unreadable/mismatched file or a pasteboard
/// failure answers `Ok(false)`. Host builds have no pasteboard and return
/// `Ok(false)` for an otherwise valid image.
pub fn write_image(data_dir: &Path, path: &str, mime: &str) -> Result<bool, CommandError> {
    let Some(image) = prepare_image(data_dir, path, mime)? else {
        return Ok(false);
    };
    Ok(imp::write_image(image.mime, image.bytes))
}

#[cfg(target_os = "ios")]
mod imp {
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::runtime::ProtocolObject;
    use objc2::AnyThread;
    use objc2_foundation::{
        NSArray, NSData, NSItemProvider, NSOperationQueue, NSSecureCoding, NSString,
    };
    use objc2_ui_kit::UIPasteboard;

    /// The "Allow Paste" prompt waits for the user, so the read may take a
    /// while; the command runs on a blocking worker, never the UI thread.
    const READ_TIMEOUT: Duration = Duration::from_secs(60);
    /// A clear or a change-count read never prompts; the cap only keeps a
    /// stuck UI thread from pinning the worker.
    const CLEAR_TIMEOUT: Duration = Duration::from_secs(5);
    /// A local-only image write never prompts; the cap only keeps a stuck main
    /// thread from pinning the worker.
    const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

    pub(super) fn read_clipboard_text() -> Option<String> {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: the pasteboard is a process-wide singleton.
            let text = unsafe { UIPasteboard::generalPasteboard().string() };
            let _ = tx.send(text.map(|text| text.to_string()));
        });
        // SAFETY: iOS presents the paste authorization prompt only when the
        // read starts on the main thread; a worker-thread read is refused with
        // PBErrorDomain 13. The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(READ_TIMEOUT).ok().flatten()
    }

    pub(super) fn clear_clipboard() {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: the pasteboard is a process-wide singleton; a `None`
            // string clears the general pasteboard.
            unsafe { UIPasteboard::generalPasteboard().setString(None) };
            let _ = tx.send(());
        });
        // SAFETY: pasteboard access, like the read path, must start on the
        // main thread. The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        let _ = rx.recv_timeout(CLEAR_TIMEOUT);
    }

    /// A blocked main thread times out to `"0"`, the caller's untrusted
    /// marker: the UI skips the clear on it, and the shell entry rejects an
    /// empty or `"0"` mark before this compare ever runs.
    pub(super) fn clipboard_mark() -> String {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: the pasteboard is a process-wide singleton; reading
            // `changeCount` is a plain property read and never prompts.
            let mark = unsafe { UIPasteboard::generalPasteboard().changeCount() };
            let _ = tx.send(mark.to_string());
        });
        // SAFETY: pasteboard access must start on the main thread, as above.
        // The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(CLEAR_TIMEOUT)
            .unwrap_or_else(|_| "0".to_owned())
    }

    /// The normal path never passes `"0"`: the caller already skipped it.
    pub(super) fn clear_if_unchanged(mark: &str) -> bool {
        let expected = mark.to_owned();
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // The pasteboard is a process-wide singleton; the compare and the
            // clear share one main-thread access, so nothing can change the
            // pasteboard in between.
            let pasteboard = UIPasteboard::generalPasteboard();
            // SAFETY: the pasteboard is a process-wide singleton.
            let unchanged = unsafe { pasteboard.changeCount() }.to_string() == expected;
            if unchanged {
                unsafe { pasteboard.setString(None) };
            }
            let _ = tx.send(unchanged);
        });
        // SAFETY: pasteboard access must start on the main thread, as above.
        // The block owns its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(CLEAR_TIMEOUT).unwrap_or(false)
    }

    /// Writes one already-validated JPEG/PNG to the general pasteboard as a
    /// provider representation, `localOnly: true` so the plaintext never
    /// syncs through Universal Clipboard. Runs on the main thread and answers
    /// `false` on timeout or if the pasteboard holds no item afterwards.
    pub(super) fn write_image(mime: &'static str, bytes: Vec<u8>) -> bool {
        let uti = match mime {
            "image/jpeg" => "public.jpeg",
            "image/png" => "public.png",
            _ => return false,
        };
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move || {
            // SAFETY: NSData copies the bytes into its own storage, and the
            // item provider retains the data it was initialized with.
            let data = unsafe {
                NSData::dataWithBytes_length(bytes.as_ptr().cast(), bytes.len())
            };
            let type_identifier = NSString::from_str(uti);
            // SAFETY: NSData conforms to NSSecureCoding and the provider takes
            // the item and type identifier for its representation.
            let provider = unsafe {
                NSItemProvider::initWithItem_typeIdentifier(
                    NSItemProvider::alloc(),
                    Some(ProtocolObject::<dyn NSSecureCoding>::from_ref(&*data)),
                    Some(&type_identifier),
                )
            };
            let providers = NSArray::from_retained_slice(&[provider]);
            let pasteboard = UIPasteboard::generalPasteboard();
            // SAFETY: the pasteboard is a process-wide singleton on the main
            // thread. A write bumps the change count even if an earlier item
            // was present, so both checks together confirm this write landed.
            let before = unsafe { pasteboard.changeCount() };
            pasteboard.setItemProviders_localOnly_expirationDate(&providers, true, None);
            let written = unsafe {
                pasteboard.changeCount() != before && pasteboard.numberOfItems() > 0
            };
            let _ = tx.send(written);
        });
        // SAFETY: pasteboard access must start on the main thread, as above.
        // The block owns the bytes and its channel sender.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        rx.recv_timeout(WRITE_TIMEOUT).unwrap_or(false)
    }
}

/// Host builds run the shell's unit tests only; there is no pasteboard.
#[cfg(not(target_os = "ios"))]
mod imp {
    pub(super) fn read_clipboard_text() -> Option<String> {
        None
    }

    pub(super) fn clear_clipboard() {}

    pub(super) fn clipboard_mark() -> String {
        "0".to_owned()
    }

    pub(super) fn clear_if_unchanged(_mark: &str) -> bool {
        false
    }

    pub(super) fn write_image(_mime: &'static str, _bytes: Vec<u8>) -> bool {
        false
    }
}

#[cfg(all(test, not(target_os = "ios")))]
mod tests {
    use super::*;

    /// The host has no pasteboard: the marker is a constant and the
    /// conditional clear never claims a clear.
    #[test]
    fn a_host_build_has_no_clipboard_marker() {
        assert_eq!(clipboard_mark(), "0");
    }

    #[test]
    fn a_host_build_never_clears_the_clipboard() {
        assert!(!clipboard_clear_if_unchanged("0"));
    }

    #[test]
    fn only_a_nonzero_marker_is_trustworthy() {
        assert!(!mark_is_trustworthy(""));
        assert!(!mark_is_trustworthy("0"));
        assert!(mark_is_trustworthy("1"));
        assert!(mark_is_trustworthy("7"));
    }

    #[test]
    fn an_untrusted_marker_is_rejected_before_the_pasteboard() {
        assert!(!clipboard_clear_if_unchanged(""));
        assert!(!clipboard_clear_if_unchanged("0"));
    }
}

#[cfg(all(test, not(target_os = "ios")))]
mod image_tests {
    use super::*;
    use std::path::PathBuf;

    use keel_contracts::error::ErrorCode;

    const PNG: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02];
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02];

    struct TestDir {
        root: PathBuf,
    }

    impl TestDir {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "keel-ios-clipboard-{name}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            Self { root }
        }

        fn path(&self, relative: &str) -> PathBuf {
            self.root.join(relative)
        }

        fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
            let path = self.path(relative);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&path, bytes).unwrap();
            path
        }

        fn put_shell(&self, relative: &str, bytes: &[u8]) -> String {
            self.write(&format!("secure/media-tmp/shell/{relative}"), bytes)
                .to_str()
                .unwrap()
                .to_owned()
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn invalid(result: Result<Option<PreparedImage>, CommandError>) -> bool {
        matches!(result, Err(error) if error.code == ErrorCode::InvalidInput)
    }

    #[test]
    fn accepts_png_and_jpeg_across_shell_subtrees() {
        let dir = TestDir::new("accept");
        let png = dir.put_shell("received/a.png", PNG);
        let jpeg = dir.put_shell("drafts/outbox/nested/b.jpg", JPEG);
        let prepared = prepare_image(&dir.root, &png, "image/png")
            .unwrap()
            .expect("png accepted");
        assert_eq!(prepared.mime, "image/png");
        assert_eq!(prepared.bytes, PNG);
        let prepared = prepare_image(&dir.root, &jpeg, "image/jpeg")
            .unwrap()
            .expect("jpeg accepted");
        assert_eq!(prepared.mime, "image/jpeg");
        assert_eq!(prepared.bytes, JPEG);
    }

    #[test]
    fn rejects_unsupported_mime_and_malformed_paths() {
        let dir = TestDir::new("invalid");
        let png = dir.put_shell("drafts/a.png", PNG);
        for mime in ["image/gif", "", "image/jpg", "IMAGE/PNG", "image/webp"] {
            assert!(
                invalid(prepare_image(&dir.root, &png, mime)),
                "mime {mime:?}"
            );
        }
        assert!(invalid(prepare_image(&dir.root, "", "image/png")));
        assert!(invalid(prepare_image(&dir.root, "drafts/a.png", "image/png")));
        let dotdot = dir.path("secure/media-tmp/shell/drafts/../drafts/a.png");
        assert!(invalid(prepare_image(
            &dir.root,
            dotdot.to_str().unwrap(),
            "image/png"
        )));
        let outside = dir.write("outside.png", PNG);
        assert!(invalid(prepare_image(
            &dir.root,
            outside.to_str().unwrap(),
            "image/png"
        )));
        let system = Path::new("/etc/passwd");
        if system.is_file() {
            assert!(invalid(prepare_image(
                &dir.root,
                system.to_str().unwrap(),
                "image/png"
            )));
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_targets_and_symlinked_ancestors() {
        let dir = TestDir::new("symlink");
        let target = dir.put_shell("drafts/a.png", PNG);
        let link = dir.path("secure/media-tmp/shell/drafts/link.png");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(invalid(prepare_image(
            &dir.root,
            link.to_str().unwrap(),
            "image/png"
        )));

        let outside = dir.path("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.png"), PNG).unwrap();
        let linked_dir = dir.path("secure/media-tmp/shell/drafts/linkdir");
        std::os::unix::fs::symlink(&outside, &linked_dir).unwrap();
        let through = linked_dir.join("secret.png");
        assert!(invalid(prepare_image(
            &dir.root,
            through.to_str().unwrap(),
            "image/png"
        )));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_a_symlinked_shell_root() {
        let dir = TestDir::new("symlink-root");
        let outside = dir.path("outside-shell");
        std::fs::create_dir_all(outside.join("drafts")).unwrap();
        std::fs::write(outside.join("drafts/a.png"), PNG).unwrap();
        std::fs::create_dir_all(dir.path("secure/media-tmp")).unwrap();
        std::os::unix::fs::symlink(
            &outside,
            dir.path("secure/media-tmp/shell"),
        )
        .unwrap();
        let path = dir.path("secure/media-tmp/shell/drafts/a.png");
        assert!(invalid(prepare_image(
            &dir.root,
            path.to_str().unwrap(),
            "image/png"
        )));
    }

    #[test]
    fn missing_tree_or_unreadable_content_is_not_copied() {
        let dir = TestDir::new("content");
        let before_tree = dir.path("secure/media-tmp/shell/drafts/a.png");
        assert!(prepare_image(&dir.root, before_tree.to_str().unwrap(), "image/png")
            .unwrap()
            .is_none());
        let outside = dir.write("outside.png", PNG);
        assert!(invalid(prepare_image(
            &dir.root,
            outside.to_str().unwrap(),
            "image/png"
        )));

        let allowed = dir.put_shell("drafts/a.png", PNG);
        let missing = dir.path("secure/media-tmp/shell/drafts/missing.png");
        assert!(prepare_image(&dir.root, missing.to_str().unwrap(), "image/png")
            .unwrap()
            .is_none());
        let empty = dir.put_shell("drafts/empty.png", b"");
        assert!(prepare_image(&dir.root, &empty, "image/png").unwrap().is_none());
        let mismatch = dir.put_shell("drafts/mismatch.png", JPEG);
        assert!(prepare_image(&dir.root, &mismatch, "image/png")
            .unwrap()
            .is_none());
        let mismatch_jpeg = dir.put_shell("drafts/mismatch.jpg", PNG);
        assert!(prepare_image(&dir.root, &mismatch_jpeg, "image/jpeg")
            .unwrap()
            .is_none());
        let short_jpeg = dir.put_shell("drafts/short.jpg", &[0xFF, 0xD8, 0x00, 0xFF]);
        assert!(prepare_image(&dir.root, &short_jpeg, "image/jpeg")
            .unwrap()
            .is_none());
        let short_png = dir.put_shell("drafts/short.png", &PNG[..7]);
        assert!(prepare_image(&dir.root, &short_png, "image/png")
            .unwrap()
            .is_none());
        let directory = dir.path("secure/media-tmp/shell/drafts");
        assert!(prepare_image(&dir.root, directory.to_str().unwrap(), "image/png")
            .unwrap()
            .is_none());
        assert_eq!(
            prepare_image(&dir.root, &allowed, "image/png")
                .unwrap()
                .unwrap()
                .bytes,
            PNG
        );
    }

    #[test]
    fn enforces_the_ten_mebibyte_cap() {
        let dir = TestDir::new("size");
        let mut at_cap = PNG.to_vec();
        at_cap.resize(MAX_CLIPBOARD_IMAGE_BYTES as usize, 0);
        let at_cap_path = dir.put_shell("drafts/at-cap.png", &at_cap);
        assert_eq!(
            prepare_image(&dir.root, &at_cap_path, "image/png")
                .unwrap()
                .map(|image| image.bytes.len()),
            Some(MAX_CLIPBOARD_IMAGE_BYTES as usize)
        );
        let mut over_cap = at_cap;
        over_cap.push(0);
        let over_cap_path = dir.put_shell("drafts/over-cap.png", &over_cap);
        assert!(prepare_image(&dir.root, &over_cap_path, "image/png")
            .unwrap()
            .is_none());
    }

    #[test]
    fn host_write_image_answers_false_for_valid_file_and_rejects_invalid_requests() {
        let dir = TestDir::new("host");
        let png = dir.put_shell("drafts/a.png", PNG);
        assert!(!write_image(&dir.root, &png, "image/png").unwrap());
        assert_eq!(
            write_image(&dir.root, &png, "image/gif").unwrap_err().code,
            ErrorCode::InvalidInput
        );
        let outside = dir.write("outside.png", PNG);
        assert_eq!(
            write_image(&dir.root, outside.to_str().unwrap(), "image/png")
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
    }
}
