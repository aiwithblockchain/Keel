//! Android setup for the TLS verifier used by every reqwest HTTPS client.
//!
//! `keel-session` enables reqwest's `rustls` feature, which links
//! `rustls-platform-verifier`. On Android that crate must receive the process
//! `JavaVM` and `Application` context before its first use; otherwise its
//! `global()` accessor panics inside a tokio worker and the command future
//! never settles (observed as Chats stuck on "Loading conversations…").
//!
//! Tao initializes `ndk-context` from `WryActivity.onCreate` (JavaVM +
//! application context) before this shell's `run()`, so the pointers are
//! available here. Every failure is reported as an error instead of panicking,
//! and the shell then fails closed for HTTPS messaging.

use std::sync::atomic::{AtomicBool, Ordering};

use jni022::objects::JObject;
use jni022::JavaVM;

static TLS_READY: AtomicBool = AtomicBool::new(false);

/// True once the platform verifier accepted its JVM/context.
pub(crate) fn tls_ready() -> bool {
    TLS_READY.load(Ordering::SeqCst)
}

/// Initializes the verifier shared with reqwest. Never panics: a missing
/// runtime or a JNI failure is returned as a message and TLS stays closed.
pub(crate) fn init_rustls_platform_verifier() -> Result<(), String> {
    // The accessor itself panics before tao initializes the context; catch
    // that so a broken platform never reaches the crate's own `expect`.
    let context = std::panic::catch_unwind(ndk_context::android_context)
        .map_err(|_| "ndk-context is not initialized".to_string())?;
    // SAFETY: tao initialized both pointers from `WryActivity.onCreate` and
    // they stay valid for the process. `JavaVM::from_raw` asserts non-null, so
    // reject a null pointer before handing it over.
    let vm_ptr: *mut jni022::sys::JavaVM = context.vm().cast();
    if vm_ptr.is_null() {
        return Err("ndk-context has no JavaVM".to_string());
    }
    let vm = unsafe { JavaVM::from_raw(vm_ptr) };
    // `attach_current_thread` is `Result<T, E>` where `T` is the closure's
    // `Ok` type. The closure returns `Result<(), JNIError>`, so `T = ()` and
    // the call is a single-level `Result<(), JNIError>`; the verifier's `Err`
    // is propagated by the `map_err` below. The explicit annotation makes the
    // compiler enforce that shape (a nested result would not type-check).
    let init: Result<(), jni022::errors::Error> = vm.attach_current_thread(|env| {
        let context_obj = unsafe { JObject::from_raw(&*env, context.context().cast()) };
        rustls_platform_verifier::android::init_with_env(env, context_obj)
    });
    init.map_err(|_| "JNI attach or verifier init failed".to_string())?;
    TLS_READY.store(true, Ordering::SeqCst);
    Ok(())
}
