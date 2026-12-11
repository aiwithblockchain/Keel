//! Minimal Objective-C runtime bridge to `PHPickerViewController`.
//!
//! The `objc2-photos-ui` 0.3.2 bindings for PHPicker are gated to macOS, so
//! this file is the only place that touches the runtime by name: it creates
//! the configuration/picker, holds the delegate and reads the picked file out
//! of its `NSItemProvider`. Everything after the bytes come back (container
//! sniffing, temp files, protection, transcoding) lives in safe Rust.

use std::cell::RefCell;
use std::path::Path;
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol};
use objc2::{define_class, msg_send, AnyThread, DefinedClass, MainThreadMarker};
use objc2_foundation::{NSArray, NSItemProvider, NSString, NSURL};
use objc2_ui_kit::{UIApplication, UIViewController, UIWindow};

/// How long the sheet may stay up before the pick is abandoned.
const TIMEOUT: Duration = Duration::from_secs(180);

/// The bytes and original file name of one picked image. Reading the file in
/// the callback is required: PHPicker only grants access to its URL for the
/// duration of the completion handler.
pub(super) struct PickedFile {
    pub name: Option<String>,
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
            let block =
                RcBlock::new(move |url: *mut NSURL, _error: *mut objc2_foundation::NSError| {
                    // SAFETY: the URL is owned by the provider and valid for
                    // this callback only, which is why the file is read now.
                    let outcome = match unsafe { url.as_ref() } {
                        Some(url) => read_picked_file(url),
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

fn read_picked_file(url: &NSURL) -> Outcome {
    let path = url.path().map(|path| path.to_string());
    let Some(path) = path else {
        return Err(());
    };
    let path = Path::new(&path);
    let bytes = std::fs::read(path).map_err(|_| ())?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    Ok(Some(PickedFile { name, bytes }))
}

// UIKit only keeps a weak reference to a presented controller's delegate; both
// objects stay here until the callback settles, on the main thread.
thread_local! {
    static ACTIVE_PICK: RefCell<Option<(Retained<AnyObject>, Retained<PickerDelegate>)>> =
        const { RefCell::new(None) };
}

fn configuration() -> Result<Retained<AnyObject>, ()> {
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
        let _: () = msg_send![&*configuration, setSelectionLimit: 1isize];
        Ok(configuration)
    }
}

fn create_picker(delegate: &PickerDelegate) -> Result<Retained<AnyObject>, ()> {
    let configuration = configuration()?;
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
    let (tx, rx) = mpsc::channel();
    match run_on_main(move || -> Result<(), ()> {
        let mtm = MainThreadMarker::new().ok_or(())?;
        let delegate = PickerDelegate::new(tx);
        let picker = create_picker(&delegate)?;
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
