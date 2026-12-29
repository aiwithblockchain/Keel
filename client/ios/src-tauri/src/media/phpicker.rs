//! Minimal Objective-C runtime bridge to `PHPickerViewController`.
//!
//! The `objc2-photos-ui` 0.3.2 bindings for PHPicker are gated to macOS, so
//! this file is the only place that touches the runtime by name: it creates
//! the configuration/picker, holds the delegate and reads the picked file out
//! of its `NSItemProvider`. Everything after the bytes come back (container
//! sniffing, temp files, protection, transcoding) lives in safe Rust.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use block2::RcBlock;
use keel_session::StorageGate;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol};
use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker};
use objc2_foundation::{NSArray, NSItemProvider, NSString, NSURL};
use objc2_ui_kit::{UIApplication, UIViewController, UIWindow};

/// How long the sheet may stay up before the pick is abandoned.
const TIMEOUT: Duration = Duration::from_secs(180);
/// Per-image deadline: a provider callback that has not settled by then is
/// counted failed so one stuck image cannot hold the batch until the window.
const PICK_TIMEOUT: Duration = Duration::from_secs(30);
/// Shared multi-select cap; over-limit results are dropped, not counted failed.
const MAX_PICKS: usize = 9;

/// One system picker presentation at a time. A second concurrent call would
/// stack a sheet on the live one and overwrite the thread-local holder,
/// dropping the first delegate so its buttons stop responding.
static PICKER_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct PickerInFlight;

impl PickerInFlight {
    fn acquire() -> Option<Self> {
        PICKER_IN_FLIGHT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for PickerInFlight {
    fn drop(&mut self) {
        PICKER_IN_FLIGHT.store(false, Ordering::Release);
    }
}

/// The bytes and original file name of one picked image. Reading the file in
/// the callback is required: PHPicker only grants access to its URL for the
/// duration of the completion handler.
pub(super) struct PickedFile {
    pub name: Option<String>,
    /// `NSItemProvider.suggestedName`: display metadata only, never a path.
    pub suggested_name: Option<String>,
    pub bytes: Vec<u8>,
}

type Outcome = Result<Option<PickedFile>, ()>;
type OutcomeSender = mpsc::Sender<Outcome>;

struct PickerIvars {
    sender: Mutex<Option<OutcomeSender>>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements; the ivars hold a
    // one-shot channel that the callback takes and drops.
    #[unsafe(super(NSObject))]
    #[name = "KeelPHPickerDelegate"]
    #[ivars = PickerIvars]
    struct PickerDelegate;

    unsafe impl NSObjectProtocol for PickerDelegate {}

    impl PickerDelegate {
        #[unsafe(method(picker:didFinishPicking:))]
        fn picker_did_finish_picking(&self, picker: &AnyObject, results: &NSArray<AnyObject>) {
            // SAFETY: the object is the presented PHPickerViewController, a
            // UIViewController, and this callback runs on the main thread.
            let controller =
                unsafe { &*(picker as *const AnyObject as *const UIViewController) };
            controller.dismissViewControllerAnimated_completion(true, None);
            if results.count() == 0 {
                self.finish(Ok(None));
                return;
            }
            let result = results.objectAtIndex(0);
            // SAFETY: PHPickerResult exposes `itemProvider`; the result array
            // is live for this callback. A nil provider is a failed pick.
            let provider: Option<Retained<NSItemProvider>> =
                unsafe { msg_send![&*result, itemProvider] };
            let Some(provider) = provider else {
                self.finish(Err(()));
                return;
            };
            let sender = self.ivars().sender.lock().ok().and_then(|mut s| s.take());
            let Some(sender) = sender else {
                return;
            };
            // Display metadata only, captured before the provider callback.
            let suggested_name = provider.suggestedName().map(|name| name.to_string());
            let block =
                RcBlock::new(move |url: *mut NSURL, _error: *mut objc2_foundation::NSError| {
                    // SAFETY: the URL is owned by the provider and valid for
                    // this callback only, which is why the file is read now.
                    let outcome = match unsafe { url.as_ref() } {
                        Some(url) => read_picked_file(url, suggested_name.as_deref()),
                        None => Err(()),
                    };
                    let _ = sender.send(outcome);
                });
            // SAFETY: the type identifier is a framework UTType string and the
            // block owns everything it captures.
            unsafe {
                provider.loadFileRepresentationForTypeIdentifier_completionHandler(
                    &NSString::from_str("public.image"),
                    &block,
                );
            }
        }
    }
);

impl PickerDelegate {
    fn new(sender: OutcomeSender) -> Retained<Self> {
        let this = Self::alloc().set_ivars(PickerIvars {
            sender: Mutex::new(Some(sender)),
        });
        // SAFETY: NSObject's init on a fully initialized allocation.
        unsafe { msg_send![super(this), init] }
    }

    fn finish(&self, outcome: Outcome) {
        if let Some(sender) = self.ivars().sender.lock().ok().and_then(|mut s| s.take()) {
            let _ = sender.send(outcome);
        }
    }
}

fn read_picked_file(url: &NSURL, suggested_name: Option<&str>) -> Outcome {
    let path = url.path().map(|path| path.to_string());
    let Some(path) = path else {
        return Err(());
    };
    let path = Path::new(&path);
    let bytes = std::fs::read(path).map_err(|_| ())?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    Ok(Some(PickedFile {
        name,
        suggested_name: suggested_name.map(str::to_owned),
        bytes,
    }))
}

// UIKit only keeps a weak reference to a presented controller's delegate; both
// objects stay here until the callback settles, on the main thread.
thread_local! {
    static ACTIVE_PICK: RefCell<Option<(Retained<AnyObject>, Retained<PickerDelegate>)>> =
        const { RefCell::new(None) };
}

fn configuration(limit: isize, ordered: bool) -> Result<Retained<AnyObject>, ()> {
    // SAFETY: both classes exist on iOS; the selectors are the documented
    // ones, and the returned objects are owned.
    unsafe {
        let configuration_class = AnyClass::get(c"PHPickerConfiguration").ok_or(())?;
        let configuration: Option<Retained<AnyObject>> = msg_send![configuration_class, new];
        let configuration = configuration.ok_or(())?;
        let filter_class = AnyClass::get(c"PHPickerFilter").ok_or(())?;
        let filter: Option<Retained<AnyObject>> = msg_send![filter_class, imagesFilter];
        let filter = filter.ok_or(())?;
        let _: () = msg_send![&*configuration, setFilter: &*filter];
        let _: () = msg_send![&*configuration, setSelectionLimit: limit];
        if ordered {
            // PHPickerConfigurationSelectionOrdered = 1 (iOS 15+); the system
            // then returns results in the order the user selected them.
            let _: () = msg_send![&*configuration, setSelection: 1isize];
        }
        Ok(configuration)
    }
}

fn create_picker(
    delegate: &AnyObject,
    limit: isize,
    ordered: bool,
) -> Result<Retained<AnyObject>, ()> {
    let configuration = configuration(limit, ordered)?;
    // SAFETY: the class is present at runtime; alloc + the documented
    // initializer consume the allocation and return an owned object.
    unsafe {
        let allocation: Allocated<AnyObject> =
            msg_send![AnyClass::get(c"PHPickerViewController").ok_or(())?, alloc];
        let picker: Option<Retained<AnyObject>> =
            msg_send![allocation, initWithConfiguration: &*configuration];
        let picker = picker.ok_or(())?;
        let _: () = msg_send![&*picker, setDelegate: delegate];
        Ok(picker)
    }
}

/// Presents the system photo picker and blocks until the user settles the
/// sheet. `Ok(None)` means cancelled; `Err(())` means the picker could not be
/// shown or the picked file could not be read.
pub(super) fn pick_image() -> Outcome {
    let Some(_in_flight) = PickerInFlight::acquire() else {
        return Err(());
    };
    let (tx, rx) = mpsc::channel();
    match run_on_main(move || -> Result<(), ()> {
        let mtm = MainThreadMarker::new().ok_or(())?;
        let delegate = PickerDelegate::new(tx);
        // SAFETY: the delegate is an Objective-C object of the class defined
        // above; setDelegate: only needs the object pointer.
        let delegate_obj: &AnyObject =
            unsafe { &*(&*delegate as *const PickerDelegate as *const AnyObject) };
        let picker = create_picker(delegate_obj, 1, false)?;
        let top = top_view_controller(mtm).ok_or(())?;
        // SAFETY: PHPickerViewController is a UIViewController subclass.
        let controller = unsafe { &*(&*picker as *const AnyObject as *const UIViewController) };
        top.presentViewController_animated_completion(controller, true, None);
        ACTIVE_PICK.with(|slot| {
            *slot.borrow_mut() = Some((picker, delegate));
        });
        Ok(())
    }) {
        Some(Ok(())) => {}
        _ => return Err(()),
    }

    let result = rx.recv_timeout(TIMEOUT).map_err(|_| ());
    release_active_picker();
    result?
}

/// Clears the thread-local holder on the main thread and dismisses a sheet
/// that is still up (timeout or an abandoned pick). UIKit is touched only
/// from the main queue.
fn release_active_picker() {
    let _: Option<()> = run_on_main(|| {
        ACTIVE_PICK.with(|slot| {
            if let Some((picker, _delegate)) = slot.borrow_mut().take() {
                // SAFETY: main thread; PHPicker is a UIViewController subclass.
                let controller =
                    unsafe { &*(&*picker as *const AnyObject as *const UIViewController) };
                controller.dismissViewControllerAnimated_completion(false, None);
            }
        });
    });
}

// ---- multi-select --------------------------------------------------------

/// A picked image already written to a protected draft file by the shim.
pub(super) struct StagedPick {
    pub path: PathBuf,
    /// Display filename for the UI; metadata only, never used in `path`.
    pub filename: Option<String>,
}

pub(super) struct PickBatch {
    pub picks: Vec<StagedPick>,
    pub failed: usize,
}

/// The channel only carries a wake-up signal; the batch itself is parked in
/// `BatchState::outcome` so `finish` and `abandon` cannot race over it.
type BatchSender = mpsc::Sender<()>;

struct BatchState {
    total: usize,
    done: usize,
    picks: Vec<Option<StagedPick>>,
    failed: usize,
    /// Per index: the callback (or the watchdog) already settled this slot.
    /// A late provider callback must not count twice.
    settled: Vec<bool>,
    /// Per index: when `loadFileRepresentation` was issued.
    sent_at: Vec<Option<Instant>>,
    /// The 180s window expired; later callbacks only delete what they stage.
    abandoned: bool,
    /// The batch result, produced exactly once by `finish` or `abandon`.
    outcome: Option<PickBatch>,
}

/// Shared by the delegate and every provider callback; results are merged by
/// index so the callback completion order never leaks into the output.
struct BatchShared {
    sender: Mutex<Option<BatchSender>>,
    /// Serializes provider reads and draft writes: at most one image payload
    /// is in memory at a time even when the system loads providers eagerly.
    file_lock: Mutex<()>,
    drafts: PathBuf,
    /// The process-wide fence; each staged file adopts under it.
    gate: Arc<StorageGate>,
    state: Mutex<BatchState>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl BatchShared {
    fn finish(&self) {
        let mut state = lock(&self.state);
        if state.abandoned || state.outcome.is_some() {
            return;
        }
        let picks = state.picks.iter_mut().filter_map(Option::take).collect();
        let failed = state.failed;
        state.outcome = Some(PickBatch { picks, failed });
        let sender = lock(&self.sender).take();
        if let Some(sender) = sender {
            let _ = sender.send(());
        }
    }

    fn take_outcome(&self) -> Result<PickBatch, ()> {
        lock(&self.state).outcome.take().ok_or(())
    }

    /// Ends the batch at the 180s window with whatever was staged so far.
    /// Indices still in flight count as failures; their late callbacks delete
    /// the files they stage instead of adding to the result. If `finish` won
    /// the race for the last slot, its complete batch is returned instead.
    fn abandon(&self) -> PickBatch {
        let mut state = lock(&self.state);
        if let Some(batch) = state.outcome.take() {
            let _ = lock(&self.sender).take();
            return batch;
        }
        state.abandoned = true;
        let _ = lock(&self.sender).take();
        let picks = state.picks.iter_mut().filter_map(Option::take).collect();
        let failed = state.failed + (state.total - state.done);
        PickBatch { picks, failed }
    }

    /// Settles indices whose callback missed its 30s deadline and wakes again
    /// at the earliest remaining deadline. Exits once the batch is finished.
    fn spawn_watchdog(self: &Arc<Self>) {
        let shared = Arc::clone(self);
        std::thread::spawn(move || loop {
            let wait = {
                let mut state = lock(&shared.state);
                if state.abandoned || state.done >= state.total {
                    return;
                }
                let now = Instant::now();
                let mut timed_out = Vec::new();
                for index in 0..state.total {
                    if state.settled[index] {
                        continue;
                    }
                    if let Some(at) = state.sent_at[index] {
                        if now.saturating_duration_since(at) >= PICK_TIMEOUT {
                            timed_out.push(index);
                        }
                    }
                }
                for index in timed_out {
                    state.settled[index] = true;
                    state.done += 1;
                    state.failed += 1;
                    if let Some(pick) = state.picks[index].take() {
                        let _ = std::fs::remove_file(&pick.path);
                    }
                }
                if state.done >= state.total {
                    drop(state);
                    shared.finish();
                    return;
                }
                state
                    .sent_at
                    .iter()
                    .enumerate()
                    .filter(|(index, _)| !state.settled[*index])
                    .filter_map(|(_, at)| *at)
                    .map(|at| (at + PICK_TIMEOUT).saturating_duration_since(now))
                    .min()
                    .unwrap_or(PICK_TIMEOUT)
            };
            std::thread::sleep(wait);
        });
    }
}

struct MultiIvars {
    shared: Arc<BatchShared>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements; the ivars hold the
    // shared batch state that every provider callback locks.
    #[unsafe(super(NSObject))]
    #[name = "KeelPHPickerMultiDelegate"]
    #[ivars = MultiIvars]
    struct MultiPickerDelegate;

    unsafe impl NSObjectProtocol for MultiPickerDelegate {}

    impl MultiPickerDelegate {
        #[unsafe(method(picker:didFinishPicking:))]
        fn picker_did_finish_picking(&self, picker: &AnyObject, results: &NSArray<AnyObject>) {
            // SAFETY: the object is the presented PHPickerViewController, a
            // UIViewController, and this callback runs on the main thread.
            let controller =
                unsafe { &*(picker as *const AnyObject as *const UIViewController) };
            controller.dismissViewControllerAnimated_completion(true, None);
            let count = results.count().min(MAX_PICKS);
            if count == 0 {
                self.ivars().shared.finish();
                return;
            }
            {
                let mut state = lock(&self.ivars().shared.state);
                state.total = count;
                state.picks = (0..count).map(|_| None).collect();
                state.settled = vec![false; count];
                state.sent_at = vec![None; count];
            }
            for index in 0..count {
                let result = results.objectAtIndex(index);
                // SAFETY: PHPickerResult exposes `itemProvider`; the result
                // array is live for this callback. A nil provider is a failed
                // pick, not a reason to drop the whole batch.
                let provider: Option<Retained<NSItemProvider>> =
                    unsafe { msg_send![&*result, itemProvider] };
                match provider {
                    Some(provider) => {
                        let shared = Arc::clone(&self.ivars().shared);
                        lock(&shared.state).sent_at[index] = Some(Instant::now());
                        // Display metadata only; each pick keeps its own name.
                        let suggested_name = provider.suggestedName().map(|name| name.to_string());
                        let block = RcBlock::new(
                            move |url: *mut NSURL, _error: *mut objc2_foundation::NSError| {
                                // The URL is valid only inside this callback;
                                // the read and the protected draft write happen
                                // here, off the main thread and serialized.
                                let staged: Option<Result<StagedPick, ()>> = {
                                    let _guard = lock(&shared.file_lock);
                                    let open = {
                                        let state = lock(&shared.state);
                                        !state.abandoned && !state.settled[index]
                                    };
                                    if open {
                                        Some(match unsafe { url.as_ref() } {
                                            Some(url) => stage_file(
                                                url,
                                                suggested_name.as_deref(),
                                                &shared.drafts,
                                                &shared.gate,
                                            ),
                                            None => Err(()),
                                        })
                                    } else {
                                        None
                                    }
                                };
                                let Some(staged) = staged else { return };
                                let mut state = lock(&shared.state);
                                if state.abandoned || state.settled[index] {
                                    // The watchdog settled this slot (or the
                                    // window closed) while the file was being
                                    // staged: drop only what this callback
                                    // wrote and leave the counts alone.
                                    drop(state);
                                    if let Ok(pick) = staged {
                                        let _ = std::fs::remove_file(&pick.path);
                                    }
                                    return;
                                }
                                match staged {
                                    Ok(pick) => state.picks[index] = Some(pick),
                                    Err(()) => state.failed += 1,
                                }
                                state.settled[index] = true;
                                state.done += 1;
                                let done = state.done >= state.total;
                                drop(state);
                                if done {
                                    shared.finish();
                                }
                            },
                        );
                        // SAFETY: the type identifier is a framework UTType
                        // string and the block owns everything it captures.
                        unsafe {
                            provider.loadFileRepresentationForTypeIdentifier_completionHandler(
                                &NSString::from_str("public.image"),
                                &block,
                            );
                        }
                    }
                    None => {
                        let shared = &self.ivars().shared;
                        let mut state = lock(&shared.state);
                        if !state.abandoned && !state.settled[index] {
                            state.settled[index] = true;
                            state.failed += 1;
                            state.done += 1;
                        }
                        let done = state.done >= state.total;
                        drop(state);
                        if done {
                            shared.finish();
                        }
                    }
                }
            }
            self.ivars().shared.spawn_watchdog();
        }
    }
);

impl MultiPickerDelegate {
    fn new(shared: Arc<BatchShared>) -> Retained<Self> {
        let this = Self::alloc().set_ivars(MultiIvars { shared });
        // SAFETY: NSObject's init on a fully initialized allocation.
        unsafe { msg_send![super(this), init] }
    }
}

fn stage_file(
    url: &NSURL,
    suggested_name: Option<&str>,
    drafts: &Path,
    gate: &StorageGate,
) -> Result<StagedPick, ()> {
    let path = url.path().map(|path| path.to_string()).ok_or(())?;
    let source = Path::new(&path);
    let bytes = std::fs::read(source).map_err(|_| ())?;
    let name = source
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    let filename = super::display_filename(suggested_name, name.as_deref());
    let extension = name
        .as_deref()
        .and_then(|name| Path::new(name).extension())
        .and_then(|extension| extension.to_str())
        .filter(|extension| {
            !extension.is_empty()
                && extension.len() <= 8
                && extension.chars().all(|c| c.is_ascii_alphanumeric())
        })
        .map(|extension| extension.to_ascii_lowercase())
        .unwrap_or_else(|| "img".to_owned());
    let target = super::unique_path(drafts, "pick", &extension);
    // Two-phase adopt: a failed write can leave a truncated staging file
    // behind, but it never reaches `drafts/` as a target, and an erase landing
    // mid-write removes it (design §5.3④, P1b-1b).
    let adopted = super::adopt_staged(gate, drafts, &target, |staged| {
        std::fs::write(staged, &bytes).map_err(|_| crate::error::internal())
    });
    if adopted.is_err() {
        return Err(());
    }
    // Only the committed target is protected; the staging file never is.
    if super::ios::protect_file(&target).is_err() {
        let _ = std::fs::remove_file(&target);
        return Err(());
    }
    Ok(StagedPick { path: target, filename })
}

thread_local! {
    static ACTIVE_MULTI_PICK: RefCell<
        Option<(Retained<AnyObject>, Retained<MultiPickerDelegate>)>,
    > = const { RefCell::new(None) };
}

/// Presents the multi-select sheet and blocks until every provider callback
/// settles or the 180s window closes. Cancel is an empty batch with no
/// failures; a closed window returns the staged files with `abandoned` set so
/// the caller can still send the partial batch.
pub(super) fn pick_images(drafts: &Path, gate: Arc<StorageGate>) -> Result<PickBatch, ()> {
    let Some(_in_flight) = PickerInFlight::acquire() else {
        return Err(());
    };
    let shared = Arc::new(BatchShared {
        sender: Mutex::new(None),
        file_lock: Mutex::new(()),
        drafts: drafts.to_path_buf(),
        gate,
        state: Mutex::new(BatchState {
            total: 0,
            done: 0,
            picks: Vec::new(),
            failed: 0,
            settled: Vec::new(),
            sent_at: Vec::new(),
            abandoned: false,
            outcome: None,
        }),
    });
    let (tx, rx) = mpsc::channel();
    *lock(&shared.sender) = Some(tx);
    let present = Arc::clone(&shared);
    match run_on_main(move || -> Result<(), ()> {
        let mtm = MainThreadMarker::new().ok_or(())?;
        let delegate = MultiPickerDelegate::new(Arc::clone(&present));
        // SAFETY: the delegate is an Objective-C object of the class defined
        // above; setDelegate: only needs the object pointer.
        let delegate_obj: &AnyObject =
            unsafe { &*(&*delegate as *const MultiPickerDelegate as *const AnyObject) };
        let picker = create_picker(delegate_obj, MAX_PICKS as isize, true)?;
        let top = top_view_controller(mtm).ok_or(())?;
        // SAFETY: PHPickerViewController is a UIViewController subclass.
        let controller = unsafe { &*(&*picker as *const AnyObject as *const UIViewController) };
        top.presentViewController_animated_completion(controller, true, None);
        ACTIVE_MULTI_PICK.with(|slot| {
            *slot.borrow_mut() = Some((picker, delegate));
        });
        Ok(())
    }) {
        Some(Ok(())) => {}
        _ => return Err(()),
    }

    // The 180s window closes with a partial batch: staged files are returned,
    // every unfinished index counts as failed, and the sheet is dismissed.
    // The batch itself lives in `state.outcome`, so a last callback that
    // finishes right at the deadline either wins (its full batch is taken) or
    // loses cleanly to `abandon` — never a silently dropped result.
    // An `Err` here therefore means the pick could not start at all, not that
    // the user cancelled.
    let result = match rx.recv_timeout(TIMEOUT) {
        Ok(()) => Ok(shared.take_outcome()?),
        Err(_) => Ok(shared.abandon()),
    };
    release_active_multi_picker();
    result
}

/// Clears the multi-select holder on the main thread and dismisses a sheet
/// that is still up (timeout or an abandoned pick).
fn release_active_multi_picker() {
    let _: Option<()> = run_on_main(|| {
        ACTIVE_MULTI_PICK.with(|slot| {
            if let Some((picker, _delegate)) = slot.borrow_mut().take() {
                // SAFETY: main thread; PHPicker is a UIViewController subclass.
                let controller =
                    unsafe { &*(&*picker as *const AnyObject as *const UIViewController) };
                controller.dismissViewControllerAnimated_completion(false, None);
            }
        });
    });
}

/// Runs `action` on the main queue and waits for it; UIKit presentation must
/// happen there while the command worker blocks.
fn run_on_main<T: Send + 'static>(action: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (tx, rx) = mpsc::channel();
    let action = RefCell::new(Some(action));
    let block: RcBlock<dyn Fn()> = RcBlock::new(move || {
        if let Some(action) = action.borrow_mut().take() {
            let _ = tx.send(action());
        }
    });
    // SAFETY: the block runs once on the main queue and owns the closure and
    // its channel.
    unsafe {
        objc2_foundation::NSOperationQueue::mainQueue().addOperationWithBlock(&block);
    }
    rx.recv_timeout(TIMEOUT).ok()
}

#[allow(deprecated)] // `keyWindow` is the only scene-agnostic entry point here.
fn top_view_controller(mtm: MainThreadMarker) -> Option<Retained<UIViewController>> {
    let app = UIApplication::sharedApplication(mtm);
    let window: Retained<UIWindow> = match app.keyWindow() {
        Some(window) => window,
        None => {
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
