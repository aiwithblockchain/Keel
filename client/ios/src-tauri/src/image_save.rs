//! Saves a PNG image to the system photo library (the Share your address
//! page's Save QR action).
//!
//! Input is a base64 PNG without the `data:` prefix. Validation happens here
//! before any UIKit call: empty input, malformed base64 or a payload without
//! the PNG signature is rejected. Saving runs on the main thread (UIKit and
//! Photos require it) while the caller waits on a channel; a denied add-only
//! photo permission, a write failure or a timeout answers `false`.

use base64::Engine as _;

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_FILE_NAME_BYTES: usize = 128;

/// Decodes a base64 PNG payload and checks the PNG signature.
pub(crate) fn decode_png(png_base64: &str) -> Option<Vec<u8>> {
    if png_base64.is_empty() {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64)
        .ok()?;
    if bytes.starts_with(PNG_SIGNATURE) {
        Some(bytes)
    } else {
        None
    }
}

/// A file name is accepted only when it is a non-empty, bounded single path
/// component; it never reaches a path join on iOS, but the shell validates
/// the same contract the Android side stores under.
pub(crate) fn is_safe_file_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && trimmed.len() <= MAX_FILE_NAME_BYTES
        && !trimmed.contains(['/', '\\', '\0'])
}

/// Validates and saves already-decoded PNG bytes. `false` on any failure.
pub(crate) fn save_png_bytes_to_photos(bytes: Vec<u8>) -> bool {
    if !bytes.starts_with(PNG_SIGNATURE) {
        return false;
    }
    imp::save_png_bytes_to_photos(bytes)
}

#[cfg(target_os = "ios")]
mod imp {
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicPtr, Ordering};
    use std::sync::{mpsc, Mutex};
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, sel, MainThreadMarker, MainThreadOnly};
    use objc2_foundation::{NSData, NSOperationQueue};
    use objc2_ui_kit::UIImage;

    /// A save waits for the user to answer the add-only photo permission
    /// prompt on first use; after that the write itself is quick.
    const SAVE_TIMEOUT: Duration = Duration::from_secs(60);

    static TARGET: AtomicPtr<AnyObject> = AtomicPtr::new(ptr::null_mut());
    static PENDING: Mutex<Option<mpsc::Sender<bool>>> = Mutex::new(None);
    /// One save at a time: the completion target is a process-wide singleton
    /// and the pending sender is a single slot.
    static SAVE_LOCK: Mutex<()> = Mutex::new(());

    struct SaveTargetIvars;

    define_class!(
        // SAFETY: plain NSObject subclass; UIKit calls the completion selector
        // on the main thread and the object holds no state of its own.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "KeelImageSaveTarget"]
        #[ivars = SaveTargetIvars]
        struct SaveTarget;

        unsafe impl NSObjectProtocol for SaveTarget {}

        impl SaveTarget {
            #[unsafe(method(image:didFinishSavingWithError:contextInfo:))]
            fn finished_saving(
                &self,
                _image: &AnyObject,
                error: Option<&AnyObject>,
                _context_info: *mut c_void,
            ) {
                let sender = PENDING
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take();
                if let Some(sender) = sender {
                    let _ = sender.send(error.is_none());
                }
            }
        }
    );

    /// The completion target lives for the process lifetime; it is created on
    /// the main thread on first use and shared by every save.
    fn completion_target(mtm: MainThreadMarker) -> &'static AnyObject {
        let existing = TARGET.load(Ordering::Acquire);
        if !existing.is_null() {
            // SAFETY: only this function stores the pointer, always a live
            // leaked object.
            return unsafe { &*existing };
        }
        let this = mtm.alloc::<SaveTarget>().set_ivars(SaveTargetIvars);
        // SAFETY: NSObject's init on a fully initialized allocation.
        let target: Retained<SaveTarget> = unsafe { msg_send![super(this), init] };
        let raw = Retained::into_raw(target) as *mut AnyObject;
        TARGET.store(raw, Ordering::Release);
        // SAFETY: the pointer came from `Retained::into_raw` above and is
        // never released.
        unsafe { &*raw }
    }

    fn finish(success: bool) {
        let sender = PENDING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(sender) = sender {
            let _ = sender.send(success);
        }
    }

    pub(super) fn save_png_bytes_to_photos(bytes: Vec<u8>) -> bool {
        let _guard = SAVE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (tx, rx) = mpsc::channel();
        *PENDING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(tx);
        let block = RcBlock::new(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                finish(false);
                return;
            };
            // SAFETY: `bytes` is a live buffer for the call and NSData copies
            // the bytes into its own storage.
            let data = unsafe {
                NSData::dataWithBytes_length(bytes.as_ptr().cast(), bytes.len())
            };
            let Some(image) = UIImage::imageWithData(&data) else {
                finish(false);
                return;
            };
            let target = completion_target(mtm);
            // SAFETY: the target implements the completion selector and stays
            // alive for the process lifetime; nil context info is allowed.
            unsafe {
                image.write_to_saved_photos_album(
                    Some(target),
                    Some(sel!(image:didFinishSavingWithError:contextInfo:)),
                    ptr::null_mut(),
                );
            }
        });
        // SAFETY: UIKit and the photo library must be driven from the main
        // thread; the block owns the PNG bytes.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        let saved = rx.recv_timeout(SAVE_TIMEOUT).unwrap_or(false);
        *PENDING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        saved
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    pub(super) fn save_png_bytes_to_photos(_bytes: Vec<u8>) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn decode_png_accepts_base64_png_and_rejects_bad_input() {
        let png = [PNG_SIGNATURE, b"payload"].concat();
        assert_eq!(decode_png(&encode(&png)), Some(png));
        assert_eq!(decode_png(""), None);
        assert_eq!(decode_png("not base64!"), None);
        assert_eq!(decode_png(&encode(b"GIF89a")), None);
    }

    #[test]
    fn safe_file_name_rejects_paths_and_empty_names() {
        assert!(is_safe_file_name("keel-address.png"));
        assert!(!is_safe_file_name(""));
        assert!(!is_safe_file_name("   "));
        assert!(!is_safe_file_name("../keel.png"));
        assert!(!is_safe_file_name("dir/keel.png"));
        assert!(!is_safe_file_name("dir\\keel.png"));
        assert!(!is_safe_file_name(&"a".repeat(MAX_FILE_NAME_BYTES + 1)));
    }

    #[test]
    fn host_build_never_claims_a_save() {
        let png = [PNG_SIGNATURE, b"payload"].concat();
        assert!(!save_png_bytes_to_photos(png));
        assert!(!save_png_bytes_to_photos(b"not a png".to_vec()));
    }
}
