//! iOS implementation of the shell media basics.
//!
//! UIKit sheets must be presented and driven on the main thread, so the picker
//! commands hop to the main queue and block the command worker on a channel
//! until the user settles the sheet — the same shape as `permissions.rs`.
//! Everything that only produces files (transcoding, recording) stays off the
//! UI thread.
//!
//! PHPicker is called through the Objective-C runtime directly: the
//! `objc2-photos-ui` 0.3.2 bindings for `PHPickerViewController` are gated to
//! macOS, while the class itself is the same on iOS. The delegate is a plain
//! object with the `picker:didFinishPicking:` selector; no compile-time
//! protocol conformance is needed at runtime.

use std::cell::RefCell;
use std::ffi::c_uint;
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use block2::RcBlock;
use keel_contracts::error::CommandError;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol};
use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_avf_audio::{
    AVAudioQuality, AVAudioRecorder, AVAudioSession, AVAudioSessionCategory,
    AVAudioSessionCategoryRecord, AVAudioSessionRecordPermission, AVEncoderAudioQualityKey,
    AVEncoderBitRateKey, AVFormatIDKey, AVNumberOfChannelsKey, AVSampleRateKey,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSData, NSDictionary, NSError, NSNumber, NSOperationQueue, NSString, NSURL};
use objc2_ui_kit::{
    UIApplication, UIColor, UIGraphicsImageRenderer, UIGraphicsImageRendererContext,
    UIGraphicsImageRendererFormat, UIImage, UIImagePickerController,
    UIImagePickerControllerInfoKey, UIImagePickerControllerOriginalImage,
    UIImagePickerControllerSourceType, UIViewController, UIWindow,
};

use super::recorder::{Cancel, FinishStart, Slot};
use super::{
    adopt_staged, capture_storage_epoch, check_recording_epoch, ImageFile, ImageFormat,
    MediaSessionWorker, PickedImage, Recording, JPEG_QUALITY, MAX_RECORD_MS,
    PREVIEW_MAX_EDGE, VOICE_MIME_M4A,
};
use crate::error;
use keel_session::StorageGate;

/// How long a sheet may stay up before the command gives up.
const SHEET_TIMEOUT: Duration = Duration::from_secs(180);
/// System permission prompt lifetime.
const PERMISSION_TIMEOUT: Duration = Duration::from_secs(120);

/// `kAudioFormatMPEG4AAC`; the constant itself is not bound by the crate.
const AUDIO_FORMAT_MPEG4_AAC: u32 = u32::from_be_bytes(*b"aac ");

// ---- files ---------------------------------------------------------------

/// Tags one shell media file. A file that cannot be protected must not stay
/// behind: callers delete it and fail closed.
pub(super) fn protect_file(path: &Path) -> Result<(), CommandError> {
    crate::storage::set_file_protection_complete(path).map_err(|_| error::internal())
}

fn load_image(path: &Path) -> Option<Retained<UIImage>> {
    let text = NSString::from_str(&path.to_string_lossy());
    // SAFETY: NSData reads a shell-owned file; UIImage decodes a copy.
    let data = NSData::dataWithContentsOfFile(&text)?;
    UIImage::imageWithData(&data)
}

fn pixel_size(image: &UIImage) -> Option<(u32, u32)> {
    // SAFETY: `size` is a plain value getter.
    let size = unsafe { image.size() };
    let (width, height) = (size.width.round(), size.height.round());
    if width.is_finite() && height.is_finite() && width >= 1.0 && height >= 1.0 {
        Some((width as u32, height as u32))
    } else {
        None
    }
}

/// Draws the image onto white (JPEG has no alpha), scales the long edge down
/// to `max_edge` when given, and writes JPEG bytes to `target`. Protection is
/// the caller's step on the final path: a two-phase adopt writes here into a
/// staging file that is renamed only after the fence check.
fn write_jpeg(
    image: &Retained<UIImage>,
    target: &Path,
    max_edge: Option<u32>,
    quality: f64,
) -> Result<(u32, u32), CommandError> {
    let (source_width, source_height) =
        pixel_size(image).ok_or_else(error::media_format_unsupported)?;
    let long_edge = source_width.max(source_height) as f64;
    let scale = match max_edge {
        Some(limit) => (f64::from(limit) / long_edge).min(1.0),
        None => 1.0,
    };
    let width = (f64::from(source_width) * scale).max(1.0);
    let height = (f64::from(source_height) * scale).max(1.0);
    let bounds = CGRect::new(CGPoint::ZERO, CGSize::new(width, height));

    let format = UIGraphicsImageRendererFormat::preferredFormat();
    format.setOpaque(true);
    // Render 1 px per point: `bounds` below is computed in pixels, and
    // `preferredFormat` would otherwise pick the device scale (3x on most
    // iPhones) and write a file three times the requested edge.
    format.setScale(1.0);
    let renderer = UIGraphicsImageRenderer::initWithSize_format(
        UIGraphicsImageRenderer::alloc(),
        CGSize::new(width, height),
        &format,
    );
    let retained = unsafe { Retained::retain(Retained::as_ptr(image).cast_mut()) }
        .ok_or_else(error::internal)?;
    let block: RcBlock<dyn Fn(NonNull<UIGraphicsImageRendererContext>)> =
        RcBlock::new(move |_context: NonNull<UIGraphicsImageRendererContext>| {
            UIColor::whiteColor().setFill();
            objc2_ui_kit::UIRectFill(bounds);
            retained.drawInRect(bounds);
        });
    // SAFETY: the renderer uses the block synchronously for this call.
    let data = unsafe {
        renderer.JPEGDataWithCompressionQuality_actions(quality, RcBlock::as_ptr(&block))
    };
    if data.length() == 0 {
        return Err(error::internal());
    }
    let text = NSString::from_str(&target.to_string_lossy());
    if !data.writeToFile_atomically(&text, true) {
        return Err(error::internal());
    }
    Ok((width.round() as u32, height.round() as u32))
}

// ---- image description ---------------------------------------------------

/// A staged pick. `format` is `None` for containers the shell does not sniff
/// (HEIC from PHPicker): UIKit still decodes them, and the outgoing copy is
/// always re-encoded to JPEG.
struct Drafted {
    path: PathBuf,
    format: Option<ImageFormat>,
    /// Display filename from the library picker; never used for naming `path`
    /// or the preview. Camera picks leave it `None`.
    filename: Option<String>,
}

fn describe_drafted(
    drafted: Drafted,
    gate: &StorageGate,
) -> Result<PickedImage, CommandError> {
    let image = load_image(&drafted.path).ok_or_else(|| error::media_format_unsupported())?;
    let (width, height) = pixel_size(&image).ok_or_else(error::media_format_unsupported)?;
    let directory = drafted
        .path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let preview = super::unique_path(&directory, "preview", "jpg");
    adopt_staged(gate, &directory, &preview, |staged| {
        write_jpeg(&image, staged, Some(PREVIEW_MAX_EDGE), JPEG_QUALITY).map(|_| ())
    })?;
    // The committed path is protected once more: rename is expected to keep
    // the attribute, but the final plaintext location must not depend on that.
    if let Err(failure) = protect_file(&preview) {
        let _ = std::fs::remove_file(&preview);
        return Err(failure);
    }
    Ok(PickedImage {
        path: drafted.path.to_string_lossy().into_owned(),
        preview_path: preview.to_string_lossy().into_owned(),
        // The send path re-encodes everything to JPEG, so an unsniffed
        // container is reported as JPEG to the shared UI.
        mime: drafted
            .format
            .map(ImageFormat::mime)
            .unwrap_or("image/jpeg")
            .to_owned(),
        width,
        height,
        filename: drafted.filename,
    })
}

/// Stages a picked file in `drafts/`. The shim already read the bytes while
/// the provider URL was valid; this side owns naming, sniffing and the
/// protected write, which goes through the fence's two-phase adopt so a
/// concurrent erase cannot leave plaintext behind (design §5.3④).
fn import_file(
    file: super::phpicker::PickedFile,
    drafts: &Path,
    gate: &StorageGate,
) -> Result<Drafted, CommandError> {
    let format = super::sniff(&file.bytes);
    let extension = match format {
        Some(format) => format.extension().to_owned(),
        None => file
            .name
            .as_deref()
            .and_then(|name| Path::new(name).extension())
            .and_then(|extension| extension.to_str())
            .filter(|extension| {
                !extension.is_empty()
                    && extension.len() <= 8
                    && extension.chars().all(|c| c.is_ascii_alphanumeric())
            })
            .map(|extension| extension.to_ascii_lowercase())
            .unwrap_or_else(|| "img".to_owned()),
    };
    let target = super::unique_path(drafts, "import", &extension);
    adopt_staged(gate, drafts, &target, |staged| {
        std::fs::write(staged, &file.bytes).map_err(|_| error::internal())
    })?;
    // Only the committed target is protected; the staging file never is.
    if let Err(failure) = protect_file(&target) {
        let _ = std::fs::remove_file(&target);
        return Err(failure);
    }
    Ok(Drafted {
        path: target,
        format,
        filename: super::display_filename(file.suggested_name.as_deref(), file.name.as_deref()),
    })
}

// ---- picker: library (PHPicker) ------------------------------------------

fn pick_library(data_dir: &Path, gate: &StorageGate) -> Result<Option<Drafted>, CommandError> {
    match super::phpicker::pick_image() {
        Ok(Some(file)) => import_file(file, &super::drafts_dir(data_dir), gate).map(Some),
        Ok(None) => Ok(None),
        Err(()) => Err(error::internal()),
    }
}

// ---- picker: camera (UIImagePickerController) ----------------------------

struct CameraIvars {
    sender: Mutex<Option<mpsc::Sender<Option<Retained<UIImage>>>>>,
}

define_class!(
    // SAFETY: NSObject subclass with interior mutability only; UIKit drives
    // the delegate protocol on the main thread.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "KeelCameraDelegate"]
    #[ivars = CameraIvars]
    struct CameraDelegate;

    unsafe impl NSObjectProtocol for CameraDelegate {}

    impl CameraDelegate {
        #[unsafe(method(imagePickerController:didFinishPickingMediaWithInfo:))]
        fn did_finish(
            &self,
            picker: &UIImagePickerController,
            info: &NSDictionary<UIImagePickerControllerInfoKey, AnyObject>,
        ) {
            // The key is a framework constant; the value is the picked image
            // for image media.
            let key = unsafe { UIImagePickerControllerOriginalImage };
            let image = info
                .objectForKey(key)
                .and_then(|object| object.downcast::<UIImage>().ok());
            if let Some(sender) = self.ivars().sender.lock().ok().and_then(|mut s| s.take()) {
                let _ = sender.send(image);
            }
            picker.dismissViewControllerAnimated_completion(true, None);
        }

        #[unsafe(method(imagePickerControllerDidCancel:))]
        fn did_cancel(&self, picker: &UIImagePickerController) {
            if let Some(sender) = self.ivars().sender.lock().ok().and_then(|mut s| s.take()) {
                let _ = sender.send(None);
            }
            picker.dismissViewControllerAnimated_completion(true, None);
        }
    }
);

impl CameraDelegate {
    fn new(
        mtm: MainThreadMarker,
        sender: mpsc::Sender<Option<Retained<UIImage>>>,
    ) -> Retained<Self> {
        let this = mtm.alloc::<Self>().set_ivars(CameraIvars {
            sender: Mutex::new(Some(sender)),
        });
        // SAFETY: NSObject's init on a fully initialized allocation.
        unsafe { msg_send![super(this), init] }
    }
}

thread_local! {
    static ACTIVE_CAMERA: RefCell<
        Option<(Retained<UIImagePickerController>, Retained<CameraDelegate>)>,
    > = const { RefCell::new(None) };
}

/// Camera access for capture. The authorization read and prompt live in
/// `permissions` so media capture and scanning can never disagree about what
/// the OS said; this only maps a refusal to the media command's error.
fn camera_authorized() -> Result<(), CommandError> {
    if crate::permissions::camera_granted() {
        Ok(())
    } else {
        Err(error::forbidden())
    }
}

fn pick_camera(data_dir: &Path, gate: &StorageGate) -> Result<Option<PathBuf>, CommandError> {
    camera_authorized()?;
    let (tx, rx) = mpsc::channel();
    match run_on_main(move || -> Result<(), ()> {
        let mtm = MainThreadMarker::new().ok_or(())?;
        if !UIImagePickerController::isSourceTypeAvailable(
            UIImagePickerControllerSourceType::Camera,
            mtm,
        ) {
            // The simulator has no camera.
            return Err(());
        }
        let picker = UIImagePickerController::new(mtm);
        let delegate = CameraDelegate::new(mtm, tx);
        picker.setSourceType(UIImagePickerControllerSourceType::Camera);
        // SAFETY: the delegate is kept alive by ACTIVE_CAMERA below.
        unsafe { picker.setDelegate(Some(&delegate)) };
        let top = top_view_controller(mtm).ok_or(())?;
        top.presentViewController_animated_completion(&picker, true, None);
        ACTIVE_CAMERA.with(|slot| {
            *slot.borrow_mut() = Some((picker, delegate));
        });
        Ok(())
    }) {
        Some(Ok(())) => {}
        _ => return Err(error::internal()),
    }

    let image = rx
        .recv_timeout(SHEET_TIMEOUT)
        .map_err(|_| error::internal())?;
    release_active_camera();
    let Some(image) = image else {
        return Ok(None);
    };
    let drafts = super::drafts_dir(data_dir);
    let target = super::unique_path(&drafts, "capture", "jpg");
    adopt_staged(gate, &drafts, &target, |staged| {
        write_jpeg(&image, staged, None, 0.9).map(|_| ())
    })?;
    if let Err(failure) = protect_file(&target) {
        let _ = std::fs::remove_file(&target);
        return Err(failure);
    }
    Ok(Some(target))
}

/// Clears the thread-local holder on the main thread and dismisses a sheet
/// that is still up after a timeout.
fn release_active_camera() {
    let _: Option<()> = run_on_main(|| {
        ACTIVE_CAMERA.with(|slot| {
            if let Some((picker, _delegate)) = slot.borrow_mut().take() {
                picker.dismissViewControllerAnimated_completion(false, None);
            }
        });
    });
}

// ---- main-thread helper --------------------------------------------------

/// Runs `action` on the main queue and waits for it, so UIKit runs on the
/// thread it requires while the command worker blocks on the channel.
fn run_on_main<T: Send + 'static>(action: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    let action = RefCell::new(Some(action));
    let block: RcBlock<dyn Fn()> = RcBlock::new(move || {
        if let Some(action) = action.borrow_mut().take() {
            let _ = tx.send(action());
        }
    });
    // SAFETY: the block runs once on the main queue; it owns the closure and
    // its channel.
    unsafe {
        NSOperationQueue::mainQueue().addOperationWithBlock(&block);
    }
    rx.recv_timeout(SHEET_TIMEOUT).ok()
}

#[allow(deprecated)] // `keyWindow` is the only scene-agnostic entry point here.
fn top_view_controller(mtm: MainThreadMarker) -> Option<Retained<UIViewController>> {
    let app = UIApplication::sharedApplication(mtm);
    let window: Retained<UIWindow> = match app.keyWindow() {
        Some(window) => window,
        None => {
            #[allow(deprecated)]
            let windows = app.windows();
            if windows.count() == 0 {
                return None;
            }
            windows.objectAtIndex(0)
        }
    };
    let mut controller = window.rootViewController()?;
    while let Some(presented) = controller.presentedViewController() {
        controller = presented;
    }
    Some(controller)
}

// ---- transcoding ---------------------------------------------------------

pub(super) fn image_to_jpeg(
    data_dir: &Path,
    gate: &StorageGate,
    source: &Path,
    max_edge: u32,
    quality: f64,
) -> Result<ImageFile, CommandError> {
    let image = load_image(source).ok_or_else(error::media_format_unsupported)?;
    let drafts = super::drafts_dir(data_dir);
    let target = super::unique_path(&drafts, "send", "jpg");
    let (width, height) = adopt_staged(gate, &drafts, &target, |staged| {
        write_jpeg(&image, staged, Some(max_edge), quality)
    })?;
    if let Err(failure) = protect_file(&target) {
        let _ = std::fs::remove_file(&target);
        return Err(failure);
    }
    let size_bytes = std::fs::metadata(&target)
        .map_err(|_| error::internal())?
        .len();
    Ok(ImageFile {
        path: target.to_string_lossy().into_owned(),
        mime: "image/jpeg".to_owned(),
        width,
        height,
        size_bytes,
    })
}

// ---- recording -----------------------------------------------------------

struct RecorderState {
    recorder: Retained<AVAudioRecorder>,
    path: PathBuf,
    started: Instant,
    /// Fence epoch at record start; the stop path commits against it.
    epoch: u64,
}

/// The slot is reserved before the permission prompt, so a second start
/// cannot pass the empty check while the first one is still being set up; a
/// cancel during the prompt is recorded on the reservation instead of taking
/// it away (see `recorder`).
static RECORDER: Mutex<Slot<RecorderState>> = Mutex::new(Slot::empty());

fn recorder() -> std::sync::MutexGuard<'static, Slot<RecorderState>> {
    RECORDER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn audio_session() -> Retained<AVAudioSession> {
    // SAFETY: the shared session is a process singleton.
    unsafe { AVAudioSession::sharedInstance() }
}

static MEDIA_SESSION_WORKER: OnceLock<Option<MediaSessionWorker>> = OnceLock::new();

const MEDIA_SESSION_OP_TIMEOUT: Duration = Duration::from_secs(2);

fn run_media_session_op(active: bool) -> bool {
    let session = audio_session();
    let selector = if active {
        objc2::sel!(activateWithOptions:completionHandler:)
    } else {
        objc2::sel!(deactivateWithOptions:completionHandler:)
    };
    let responds: bool = unsafe { msg_send![&*session, respondsToSelector: selector] };
    if responds {
        let (sender, result) = mpsc::channel();
        let block: RcBlock<dyn Fn(Bool, *mut NSError)> =
            RcBlock::new(move |ok: Bool, _error: *mut NSError| {
                let _ = sender.send(ok.as_bool());
            });
        let options: usize = 0;
        // SAFETY: the iOS 27+ selector was verified with respondsToSelector;
        // this always runs on a background worker/thread, and the completion
        // block only forwards the boolean result.
        let _: () = unsafe {
            if active {
                msg_send![
                    &*session,
                    activateWithOptions: options,
                    completionHandler: &*block
                ]
            } else {
                msg_send![
                    &*session,
                    deactivateWithOptions: options,
                    completionHandler: &*block
                ]
            }
        };
        return result
            .recv_timeout(MEDIA_SESSION_OP_TIMEOUT)
            .unwrap_or(false);
    }
    // SAFETY: the shared session is a process singleton; the fallback always
    // runs on a background worker thread, never the main thread.
    unsafe { session.setActive_error(active) }.is_ok()
}

fn media_session_worker() -> Option<&'static MediaSessionWorker> {
    MEDIA_SESSION_WORKER
        .get_or_init(|| MediaSessionWorker::start(run_media_session_op))
        .as_ref()
}

/// Runs `setActive` on the serial background worker and waits for the result.
/// Only called from background command workers; main-thread callers use
/// [`deactivate_media_session`], which never blocks the main thread.
fn set_session_active_off_main(active: bool) -> bool {
    if MainThreadMarker::new().is_some() {
        return false;
    }
    if let Some(worker) = media_session_worker() {
        if let Some(ok) = worker.set_active_wait(active, MEDIA_SESSION_OP_TIMEOUT) {
            return ok;
        }
    }
    run_media_session_op(active)
}

/// Enqueues a best-effort deactivation on the same serial worker queue as
/// activation/stop operations, so an unfinished activation on iOS 27+ or the
/// old-OS fallback cannot be overtaken by a later record start. Never blocks
/// the main thread; runs on a fresh background thread only if the worker
/// thread cannot be reached.
fn deactivate_media_session() {
    if let Some(worker) = media_session_worker() {
        if worker.set_active(false) {
            return;
        }
    }
    let _ = std::thread::Builder::new()
        .name("keel-media-session-fallback".to_string())
        .spawn(|| {
            let _ = run_media_session_op(false);
        });
}

/// `AVAudioSession`'s record-permission API is deprecated in favour of
/// `AVAudioApplication`, which only exists from iOS 17 while this shell's
/// deployment target is 15.0. The old API reports the same grant.
#[allow(deprecated)]
fn record_permission() -> Result<(), CommandError> {
    let session = audio_session();
    // SAFETY: plain permission query on the shared session.
    let status = unsafe { session.recordPermission() };
    if status == AVAudioSessionRecordPermission::Granted {
        return Ok(());
    }
    if status == AVAudioSessionRecordPermission::Denied {
        return Err(error::forbidden());
    }
    let (tx, rx) = mpsc::channel();
    let block: RcBlock<dyn Fn(Bool)> = RcBlock::new(move |granted: Bool| {
        let _ = tx.send(granted.as_bool());
    });
    // SAFETY: the block only forwards the grant flag.
    unsafe { session.requestRecordPermission(&block) };
    match rx.recv_timeout(PERMISSION_TIMEOUT) {
        Ok(true) => Ok(()),
        _ => Err(error::forbidden()),
    }
}

fn audio_settings() -> Result<Retained<NSDictionary<NSString, AnyObject>>, CommandError> {
    let format_id = NSNumber::numberWithUnsignedInt(AUDIO_FORMAT_MPEG4_AAC as c_uint);
    let sample_rate = NSNumber::numberWithDouble(44_100.0);
    let channels = NSNumber::numberWithUnsignedInt(1);
    let bitrate = NSNumber::numberWithUnsignedInt(128_000);
    let quality = NSNumber::numberWithInteger(AVAudioQuality::High.0);
    let values: [&AnyObject; 5] = [&format_id, &sample_rate, &channels, &bitrate, &quality];
    // SAFETY: every key is a framework constant.
    let keys = unsafe {
        [
            AVFormatIDKey.ok_or_else(error::internal)?,
            AVSampleRateKey.ok_or_else(error::internal)?,
            AVNumberOfChannelsKey.ok_or_else(error::internal)?,
            AVEncoderBitRateKey.ok_or_else(error::internal)?,
            AVEncoderAudioQualityKey.ok_or_else(error::internal)?,
        ]
    };
    Ok(NSDictionary::from_slices(&keys, &values))
}

pub(super) fn record_start(data_dir: &Path, gate: &StorageGate) -> Result<(), CommandError> {
    // Reserve the slot before the permission prompt: a concurrent start must
    // see it occupied, not two recorders racing for one session.
    super::recorder::reserve_or_conflict(&mut recorder())?;
    match build_recorder(data_dir, gate) {
        Ok(state) => {
            let mut slot = recorder();
            match slot.finish_start(state) {
                FinishStart::Recording => Ok(()),
                // Cancelled while the prompt was up: the recorder never
                // became visible. Clean it up and report a silent cancel —
                // the UI released the microphone button, so this is not an
                // error.
                FinishStart::Canceled(state) => {
                    drop(slot);
                    stop_and_remove(state);
                    Ok(())
                }
                FinishStart::Unexpected(state) => {
                    drop(slot);
                    stop_and_remove(state);
                    Err(error::invalid_input())
                }
            }
        }
        Err(failure) => {
            recorder().fail_start();
            Err(failure)
        }
    }
}

/// Permission, session activation and recorder setup; the caller holds the
/// reservation while this runs. The fence epoch is captured before the
/// recorder exists: the take holds no lease (up to 60 s), so the stop path
/// commits against this value.
fn build_recorder(data_dir: &Path, gate: &StorageGate) -> Result<RecorderState, CommandError> {
    let epoch = capture_storage_epoch(gate)?;
    record_permission()?;
    let session = audio_session();
    // SAFETY: the record category is a framework constant; the session is a
    // process singleton.
    unsafe {
        let category: &AVAudioSessionCategory =
            AVAudioSessionCategoryRecord.ok_or_else(error::internal)?;
        let _ = session.setCategory_error(category);
    }
    if !set_session_active_off_main(true) {
        // A timeout can return while the worker still finishes the pending
        // activation later; queue a deactivation behind it on the same worker
        // so the failed start never leaves an active Record session behind.
        deactivate_media_session();
        return Err(error::internal());
    }
    let path = super::unique_path(&super::drafts_dir(data_dir), "voice", "m4a");
    let text = NSString::from_str(&path.to_string_lossy());
    let url = NSURL::fileURLWithPath(&text);
    let settings = audio_settings()?;
    // SAFETY: shell-owned URL and a settings dictionary of the right types.
    let recorder = unsafe {
        AVAudioRecorder::initWithURL_settings_error(AVAudioRecorder::alloc(), &url, &settings)
    }
    .map_err(|_| error::internal())?;
    // SAFETY: recording into a freshly created file; the 60 s ceiling is
    // enforced by the recorder.
    let started = unsafe {
        recorder.prepareToRecord();
        recorder.recordForDuration(MAX_RECORD_MS as f64 / 1000.0)
    };
    if !started {
        let _ = std::fs::remove_file(&path);
        deactivate_media_session();
        return Err(error::internal());
    }
    Ok(RecorderState {
        recorder,
        path,
        started: Instant::now(),
        epoch,
    })
}

fn stop_and_remove(state: RecorderState) {
    // SAFETY: this recorder was created and started by this module.
    unsafe {
        state.recorder.stop();
    }
    deactivate_media_session();
    let _ = std::fs::remove_file(&state.path);
}

pub(super) fn record_stop(gate: &StorageGate) -> Result<Recording, CommandError> {
    let state = match recorder().take_recording() {
        Some(state) => state,
        // A start is still in flight and owns cleanup; a stop has nothing to
        // finalize. The reservation is left intact.
        None => return Err(error::invalid_input()),
    };
    // SAFETY: this recorder was created and started by this module.
    unsafe {
        state.recorder.stop();
    }
    deactivate_media_session();
    // The recording ran without a lease; the stop is its commit point. An
    // erase or lock during the take bumped the epoch, so the plaintext must
    // never be adopted (design §5.3④, P1b-1b).
    if let Err(failure) = check_recording_epoch(gate, state.epoch) {
        let _ = std::fs::remove_file(&state.path);
        return Err(failure);
    }
    // The final plaintext location is protected even after the epoch check.
    if let Err(failure) = protect_file(&state.path) {
        let _ = std::fs::remove_file(&state.path);
        return Err(failure);
    }
    let duration_ms = (state.started.elapsed().as_millis() as u64).min(MAX_RECORD_MS);
    let size_bytes = std::fs::metadata(&state.path)
        .map(|meta| meta.len())
        .unwrap_or(0);
    if size_bytes == 0 {
        let _ = std::fs::remove_file(&state.path);
        return Err(error::invalid_input());
    }
    Ok(Recording {
        path: state.path.to_string_lossy().into_owned(),
        mime: VOICE_MIME_M4A.to_owned(),
        duration_ms,
        size_bytes,
    })
}

pub(super) fn record_cancel() -> Result<(), CommandError> {
    let recording = match recorder().cancel() {
        Cancel::Recording(state) => Some(state),
        // A start is in flight: mark the reservation, the start stops and
        // removes its recorder and reports a silent cancel.
        Cancel::Starting | Cancel::Idle => None,
    };
    // The slot guard is gone here; cleanup never runs under the recorder
    // lock, so a future lock inside `stop_and_remove` cannot self-deadlock.
    if let Some(state) = recording {
        stop_and_remove(state);
    }
    Ok(())
}

// ---- entry points --------------------------------------------------------

pub(super) fn pick_image(
    data_dir: &Path,
    gate: &StorageGate,
    source: &str,
) -> Result<Option<PickedImage>, CommandError> {
    let drafted = match source {
        "library" => pick_library(data_dir, gate)?,
        "camera" => pick_camera(data_dir, gate)?.map(|path| Drafted {
            path,
            format: Some(ImageFormat::Jpeg),
            filename: None,
        }),
        _ => return Err(error::invalid_input()),
    };
    match drafted {
        Some(drafted) => describe_drafted(drafted, gate).map(Some),
        None => Ok(None),
    }
}

/// Multi-select from the library. The picker shim already wrote each provider
/// to a protected draft file (off the main thread and serialized); this side
/// sniffs and describes each one, dropping only the items that fail.
pub(super) fn pick_images(
    data_dir: &Path,
    gate: Arc<StorageGate>,
) -> Result<(Vec<PickedImage>, usize), CommandError> {
    let batch = match super::phpicker::pick_images(&super::drafts_dir(data_dir), gate.clone()) {
        Ok(batch) => batch,
        Err(()) => return Err(error::internal()),
    };
    let mut picks = Vec::with_capacity(batch.picks.len());
    let mut failed = batch.failed;
    for staged in batch.picks {
        let path = staged.path;
        let filename = staged.filename;
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(_) => {
                let _ = std::fs::remove_file(&path);
                failed += 1;
                continue;
            }
        };
        let drafted = Drafted {
            path,
            format: super::sniff(&bytes),
            filename,
        };
        let drafted_path = drafted.path.clone();
        match describe_drafted(drafted, &gate) {
            Ok(image) => picks.push(image),
            Err(_) => {
                let _ = std::fs::remove_file(&drafted_path);
                failed += 1;
            }
        }
    }
    Ok((picks, failed))
}
