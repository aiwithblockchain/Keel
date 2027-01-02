use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Mutex, MutexGuard, OnceLock};

use jni::objects::{JByteArray, JClass, JObject, JString, JValue};
use jni::JavaVM;
use keel_platform::{BioStatus, PlatformError, PlatformErrorCode};
use zeroize::Zeroizing;

use crate::lifecycle_queue::{EnqueueOutcome, LifecycleEventQueue};

const PLATFORM_CLASS: &str = "com.huaxia.keel.KeelPlatform";

/// Stable keystore alias used by both `KeelPlatform.kt` and the session's
/// `BioWrap.blob_ref`. The static gate asserts the two stay identical.
pub const BIO_BLOB_REF: &str = "keel.mwk.v1";

const CODE_OK: i32 = 0;
const CODE_USER_CANCEL: i32 = 1;
const CODE_LOCKOUT: i32 = 2;
const CODE_KEY_INVALIDATED: i32 = 3;
const CODE_NO_HARDWARE: i32 = 4;
const CODE_NOT_ENROLLED: i32 = 5;
const CODE_NOT_CONFIGURED: i32 = 6;
const CODE_UNSUPPORTED: i32 = 7;
const CODE_CRYPTO: i32 = 8;
const CODE_INTERNAL: i32 = 9;
const CODE_LOCKOUT_PERMANENT: i32 = 10;

const LOCKOUT_RETRY_AFTER_MS: u64 = 30_000;

const STATUS_UNSUPPORTED: i32 = 0;
const STATUS_NOT_ENROLLED: i32 = 1;
const STATUS_AVAILABLE_STRONG: i32 = 2;
const STATUS_AVAILABLE_WEAK: i32 = 3;

const CALLBACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

enum BioReply {
    Ok(Vec<u8>),
    Err(PlatformError),
}

static NEXT_CALLBACK_ID: AtomicI64 = AtomicI64::new(1);
static PENDING: OnceLock<Mutex<HashMap<i64, mpsc::SyncSender<BioReply>>>> = OnceLock::new();

fn pending() -> &'static Mutex<HashMap<i64, mpsc::SyncSender<BioReply>>> {
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn jni_failure() -> PlatformError {
    PlatformError::new(PlatformErrorCode::Internal)
}

pub(crate) fn with_env<T>(
    f: impl for<'a> FnOnce(&mut jni::JNIEnv<'a>, JObject<'a>) -> Result<T, PlatformError>,
) -> Result<T, PlatformError> {
    let context = ndk_context::android_context();
    // SAFETY: tao initializes ndk-context with the JavaVM and application
    // context before the Tauri app starts; both stay valid for the process.
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }.map_err(|_| jni_failure())?;
    let mut guard = vm.attach_current_thread().map_err(|_| jni_failure())?;
    let env: &mut jni::JNIEnv<'_> = &mut guard;
    // SAFETY: the jobject is tao's global application-context reference and
    // stays valid for the process.
    let context = unsafe { JObject::from_raw(context.context() as jni::sys::jobject) };
    f(env, context)
}

fn platform_class<'local>(
    env: &mut jni::JNIEnv<'local>,
    context: &JObject<'local>,
) -> Result<JClass<'local>, PlatformError> {
    class_by_name(env, context, PLATFORM_CLASS)
}

/// Resolves one of this app's classes through the application class loader;
/// app classes are not visible to `JNIEnv::find_class` on native threads.
pub(crate) fn class_by_name<'local>(
    env: &mut jni::JNIEnv<'local>,
    context: &JObject<'local>,
    name: &str,
) -> Result<JClass<'local>, PlatformError> {
    let loader = env
        .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
        .and_then(|value| value.l())
        .map_err(|_| jni_failure())?;
    let name = env.new_string(name).map_err(|_| jni_failure())?;
    let class = env
        .call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )
        .and_then(|value| value.l())
        .map_err(|_| jni_failure())?;
    Ok(JClass::from(class))
}

fn call_static_void(
    env: &mut jni::JNIEnv<'_>,
    class: &JClass<'_>,
    name: &str,
    signature: &str,
    args: &[JValue<'_, '_>],
) -> Result<(), PlatformError> {
    env.call_static_method(class, name, signature, args)
        .map(|_| ())
        .map_err(|_| jni_failure())
}

/// Writes one line to logcat through `android.util.Log`. Acceptance evidence
/// goes through here: Rust's stderr only reaches logcat when the device sets
/// `log.redirect-stdio`, which is not the app default. Failures are ignored —
/// logging must never take the caller down.
pub fn logcat(level: &str, message: &str) {
    let method = match level {
        "e" => "e",
        "w" => "w",
        _ => "i",
    };
    let _ = with_env(|env, context| {
        let class = class_by_name(env, &context, "android/util/Log")?;
        let tag: JObject<'_> = env.new_string("keel").map_err(|_| jni_failure())?.into();
        let text: JObject<'_> = env.new_string(message).map_err(|_| jni_failure())?.into();
        env.call_static_method(
            &class,
            method,
            "(Ljava/lang/String;Ljava/lang/String;)I",
            &[JValue::Object(&tag), JValue::Object(&text)],
        )
        .map(|_| ())
        .map_err(|_| jni_failure())
    });
}

pub fn app_data_dir() -> Result<PathBuf, PlatformError> {
    data_dir_method("getDataDir")
}

/// `Context.getFilesDir()` — the FileProvider root the camera stages into
/// (`filesDir/camera-staging`) and the legacy media tree lived under.
pub fn files_dir() -> Result<PathBuf, PlatformError> {
    data_dir_method("getFilesDir")
}

/// Re-arms the unique periodic cache job (`cancelUniqueWork` + REPLACE).
/// Called at startup and whenever the cleanup interval changes.
pub fn schedule_cache_cleanup(interval: &str) -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, "com.huaxia.keel.KeelCache")?;
        let interval = env.new_string(interval).map_err(|_| jni_failure())?;
        env.call_static_method(
            &class,
            "schedule",
            "(Landroid/content/Context;Ljava/lang/String;)V",
            &[JValue::Object(&context), JValue::Object(&interval)],
        )
        .map(|_| ())
        .map_err(|_| jni_failure())
    })
}

fn data_dir_method(method: &str) -> Result<PathBuf, PlatformError> {
    with_env(|env, context| {
        let file = env
            .call_method(&context, method, "()Ljava/io/File;", &[])
            .and_then(|value| value.l())
            .map_err(|_| jni_failure())?;
        let path = env
            .call_method(&file, "getAbsolutePath", "()Ljava/lang/String;", &[])
            .and_then(|value| value.l())
            .map_err(|_| jni_failure())?;
        let path: String = env
            .get_string(&JString::from(path))
            .map_err(|_| jni_failure())?
            .into();
        Ok(PathBuf::from(path))
    })
}

pub fn biometric_status() -> Result<BioStatus, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let status = env
            .call_static_method(
                &class,
                "biometricStatus",
                "(Landroid/content/Context;)I",
                &[JValue::Object(&context)],
            )
            .and_then(|value| value.i())
            .map_err(|_| jni_failure())?;
        Ok(match status {
            STATUS_AVAILABLE_STRONG => BioStatus::Available { strong: true },
            STATUS_AVAILABLE_WEAK => BioStatus::Available { strong: false },
            STATUS_NOT_ENROLLED => BioStatus::NotEnrolled,
            STATUS_UNSUPPORTED => BioStatus::Unsupported,
            _ => BioStatus::Unsupported,
        })
    })
}

pub fn elapsed_realtime_ms() -> Result<u64, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let value = env
            .call_static_method(&class, "elapsedRealtimeMs", "()J", &[])
            .and_then(|value| value.j())
            .map_err(|_| jni_failure())?;
        Ok(value as u64)
    })
}

pub fn set_secure(secure: bool) -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let applied = env
            .call_static_method(
                &class,
                "setSecure",
                "(Z)Z",
                &[JValue::Bool(u8::from(secure))],
            )
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())?;
        if applied {
            Ok(())
        } else {
            Err(jni_failure())
        }
    })
}

pub fn clear_clipboard() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_void(
            env,
            &class,
            "clearClipboard",
            "(Landroid/content/Context;)V",
            &[JValue::Object(&context)],
        )
    })
}

/// Clears all delivered notifications posted by this app. Kotlin rechecks
/// foreground and the expected shell generation under one serial gate before
/// cancelAll and returns false on any failure; a JNI error clears the pending
/// exception and fails closed. No notification content is read.
pub fn clear_delivered_notifications(expected_generation: u64) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let result: Result<bool, PlatformError> = (|| {
            let class = platform_class(env, &context)?;
            env.call_static_method(
                &class,
                "clearDeliveredNotifications",
                "(Landroid/content/Context;J)Z",
                &[
                    JValue::Object(&context),
                    JValue::Long(expected_generation as i64),
                ],
            )
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
}

/// Reads the shell notification-clear generation captured before eligibility.
pub fn notification_clear_generation() -> Result<u64, PlatformError> {
    with_env(|env, context| {
        let result: Result<u64, PlatformError> = (|| {
            let class = platform_class(env, &context)?;
            env.call_static_method(&class, "notificationClearGeneration", "()J", &[])
                .and_then(|value| value.j())
                .map(|value| value as u64)
                .map_err(|_| jni_failure())
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
}

/// Advances the shell generation on every core reset (background/lock/
/// invalidation/erase/duress/logout), serialized with cancelAll in Kotlin.
pub fn reset_notification_clear_generation() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let result: Result<(), PlatformError> = (|| {
            let class = platform_class(env, &context)?;
            call_static_void(env, &class, "resetNotificationClearGeneration", "()V", &[])
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
}

pub fn read_clipboard_text() -> Result<Option<String>, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let value = env
            .call_static_method(
                &class,
                "readClipboardText",
                "(Landroid/content/Context;)Ljava/lang/String;",
                &[JValue::Object(&context)],
            )
            .map_err(|_| jni_failure())?;
        let object = value.l().map_err(|_| jni_failure())?;
        if object.is_null() {
            return Ok(None);
        }
        let text: String = env
            .get_string(&JString::from(object))
            .map_err(|_| jni_failure())?
            .into();
        Ok(Some(text))
    })
}

/// Clears the clipboard only when its text still hashes to `expected`. Read,
/// compare and clear run inside one Kotlin call, so the window is as small as
/// the platform allows (there is no CAS on the system clipboard).
pub fn clear_clipboard_if_hash(expected: &str) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let expected = env.new_string(expected).map_err(|_| jni_failure())?;
        env.call_static_method(
            &class,
            "clearClipboardIfHash",
            "(Landroid/content/Context;Ljava/lang/String;)Z",
            &[JValue::Object(&context), JValue::Object(&expected)],
        )
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())
    })
}

/// Reads the refresh token. `Ok(None)` means nothing stored; any keystore or
/// preference failure is `Err`, so the caller fails closed instead of treating
/// a broken store as "logged out".
pub fn refresh_token_load() -> Result<Option<Zeroizing<String>>, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let raw = call_static_string(
            env,
            &class,
            "refreshTokenLoad",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&context)],
        )?;
        let mut parts = raw.splitn(2, ':');
        match (parts.next(), parts.next()) {
            (Some("0"), _) => Ok(None),
            (Some("1"), Some(token)) => Ok(Some(Zeroizing::new(token.to_owned()))),
            _ => Err(jni_failure()),
        }
    })
}

pub fn refresh_token_store(token: &str) -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let value = env.new_string(token).map_err(|_| jni_failure())?;
        let stored = env
            .call_static_method(
                &class,
                "refreshTokenStore",
                "(Landroid/content/Context;Ljava/lang/String;)Z",
                &[JValue::Object(&context), JValue::Object(&value)],
            )
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())?;
        if stored {
            Ok(())
        } else {
            Err(jni_failure())
        }
    })
}

pub fn refresh_token_clear() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let cleared = env
            .call_static_method(
                &class,
                "refreshTokenClear",
                "(Landroid/content/Context;)Z",
                &[JValue::Object(&context)],
            )
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())?;
        if cleared {
            Ok(())
        } else {
            Err(jni_failure())
        }
    })
}

fn call_static_string(
    env: &mut jni::JNIEnv<'_>,
    class: &JClass<'_>,
    name: &str,
    signature: &str,
    args: &[JValue<'_, '_>],
) -> Result<String, PlatformError> {
    let value = env
        .call_static_method(class, name, signature, args)
        .map_err(|_| jni_failure())?;
    let object = value.l().map_err(|_| jni_failure())?;
    if object.is_null() {
        return Err(jni_failure());
    }
    env.get_string(&JString::from(object))
        .map(Into::into)
        .map_err(|_| jni_failure())
}

pub fn notification_permission() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "notificationPermission",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&context)],
        )
    })
}

pub fn request_notification_permission() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "requestNotificationPermission",
            "()Ljava/lang/String;",
            &[],
        )
    })
}

const PUSH_CLASS: &str = "com.huaxia.keel.KeelPush";

fn push_class<'local>(
    env: &mut jni::JNIEnv<'local>,
    context: &JObject<'local>,
) -> Result<JClass<'local>, PlatformError> {
    class_by_name(env, context, PUSH_CLASS)
}

/// Read-only readiness probe for FCM push: Google Play services usable and
/// Firebase initialized. Any JNI/Kotlin failure fails closed to false.
pub(crate) fn push_available() -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let result: Result<bool, PlatformError> = (|| {
            let class = push_class(env, &context)?;
            env.call_static_method(
                &class,
                "isAvailable",
                "(Landroid/content/Context;)Z",
                &[JValue::Object(&context)],
            )
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
}

/// Returns the cached OS-issued FCM token, or None when there is no token, no
/// GMS, or any platform failure. Never logs the token.
pub(crate) fn push_current_token() -> Result<Option<String>, PlatformError> {
    with_env(|env, context| {
        let result: Result<Option<String>, PlatformError> = (|| {
            let class = push_class(env, &context)?;
            let value = env
                .call_static_method(
                    &class,
                    "currentToken",
                    "(Landroid/content/Context;)Ljava/lang/String;",
                    &[JValue::Object(&context)],
                )
                .map_err(|_| jni_failure())?;
            let object = value.l().map_err(|_| jni_failure())?;
            if object.is_null() {
                return Ok(None);
            }
            let token: String = env
                .get_string(&JString::from(object))
                .map_err(|_| jni_failure())?
                .into();
            Ok(Some(token))
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
}

/// Starts FCM token acquisition after notification permission is granted.
/// Fail-soft: errors only clear pending JNI exceptions.
pub(crate) fn push_ensure_registered() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let result = (|| -> Result<(), PlatformError> {
            let class = push_class(env, &context)?;
            call_static_void(
                env,
                &class,
                "ensureRegistered",
                "(Landroid/content/Context;)V",
                &[JValue::Object(&context)],
            )
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
}

fn push_consume_pending(method: &str) -> bool {
    with_env(|env, context| {
        let result: Result<bool, PlatformError> = (|| {
            let class = push_class(env, &context)?;
            env.call_static_method(
                &class,
                method,
                "(Landroid/content/Context;)Z",
                &[JValue::Object(&context)],
            )
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        Ok(result.unwrap_or(false))
    })
    .unwrap_or(false)
}

/// Consumes Kotlin's cold-start pending wake. `None` means no wake; an empty
/// or malformed id becomes a wake without a hint.
fn push_consume_pending_wake() -> Option<String> {
    with_env(|env, context| {
        let result: Result<Option<String>, PlatformError> = (|| {
            let class = push_class(env, &context)?;
            let value = env
                .call_static_method(
                    &class,
                    "consumePendingWake",
                    "(Landroid/content/Context;)Ljava/lang/String;",
                    &[JValue::Object(&context)],
                )
                .map_err(|_| jni_failure())?;
            let object = value.l().map_err(|_| jni_failure())?;
            if object.is_null() {
                return Ok(None);
            }
            let text: String = env
                .get_string(&JString::from(object))
                .map_err(|_| jni_failure())?
                .into();
            Ok(Some(text))
        })();
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result
    })
    .ok()
    .flatten()
}

pub(crate) fn camera_permission() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "cameraPermission",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&context)],
        )
    })
}

pub fn request_camera_permission() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "requestCameraPermission",
            "()Ljava/lang/String;",
            &[],
        )
    })
}

pub(crate) fn microphone_permission() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "microphonePermission",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&context)],
        )
    })
}

pub fn request_microphone_permission() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "requestMicrophonePermission",
            "()Ljava/lang/String;",
            &[],
        )
    })
}

pub fn scan_capabilities() -> Result<String, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_string(
            env,
            &class,
            "scanCapabilities",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&context)],
        )
    })
}

/// The camera session lives in its own class; its two `nativeScan*` callbacks
/// are implemented in `crate::scanner`.
const SCANNER_CLASS: &str = "com.huaxia.keel.KeelScanner";

/// Blocks while Kotlin binds the camera (it marshals to the main thread), so
/// callers run this on a worker thread only. `token` is the session's epoch;
/// Kotlin echoes it on every `nativeScan*` callback so a frame from an older
/// session can be told apart from the current one.
pub fn scan_start(token: i64) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, SCANNER_CLASS)?;
        env.call_static_method(
            &class,
            "start",
            "(Landroid/content/Context;J)Z",
            &[JValue::Object(&context), JValue::Long(token)],
        )
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())
    })
}

/// Also blocks until the main-thread teardown has finished, so a resolved call
/// means the preview is gone.
pub fn scan_stop() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, SCANNER_CLASS)?;
        call_static_void(env, &class, "stop", "()V", &[])
    })
}

pub fn scan_torch(on: bool) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, SCANNER_CLASS)?;
        env.call_static_method(
            &class,
            "setTorch",
            "(Z)Z",
            &[JValue::Bool(u8::from(on))],
        )
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())
    })
}

pub fn open_app_settings(notifications: bool) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        env.call_static_method(
            &class,
            "openAppSettings",
            "(Landroid/content/Context;Z)Z",
            &[
                JValue::Object(&context),
                JValue::Bool(u8::from(notifications)),
            ],
        )
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())
    })
}

pub fn open_external(url: &str) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let text = env.new_string(url).map_err(|_| jni_failure())?;
        env.call_static_method(
            &class,
            "openExternal",
            "(Landroid/content/Context;Ljava/lang/String;)Z",
            &[JValue::Object(&context), JValue::Object(&text)],
        )
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())
    })
}

/// The image writer lives in its own class so the QR save path stays separate
/// from the platform-key bridge. Blocks on MediaStore I/O, so callers run it
/// on a worker thread only.
const IMAGE_SAVE_CLASS: &str = "com.huaxia.keel.KeelImageSave";

pub fn save_image(png_base64: &str, file_name: &str) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, IMAGE_SAVE_CLASS)?;
        let data = env.new_string(png_base64).map_err(|_| jni_failure())?;
        let name = env.new_string(file_name).map_err(|_| jni_failure())?;
        env.call_static_method(
            &class,
            "savePng",
            "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Z",
            &[
                JValue::Object(&context),
                JValue::Object(&data),
                JValue::Object(&name),
            ],
        )
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())
    })
}

const CLIPBOARD_IMAGE_CLASS: &str = "com.huaxia.keel.KeelClipboardImage";

/// Stages an already validated image (JPEG/PNG bytes) under
/// `filesDir/clipboard-staging` in its own class and publishes the FileProvider
/// URI on the system clipboard. Blocks on file I/O, so callers run it on a
/// worker thread only.
pub fn write_clipboard_image(bytes: &[u8], mime: &str) -> Result<bool, PlatformError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, CLIPBOARD_IMAGE_CLASS)?;
        let data = env
            .byte_array_from_slice(bytes)
            .map_err(|_| jni_failure())?;
        let mime = env.new_string(mime).map_err(|_| jni_failure())?;
        match env.call_static_method(
            &class,
            "writeImage",
            "(Landroid/content/Context;[BLjava/lang/String;)Z",
            &[
                JValue::Object(&context),
                JValue::Object(&data),
                JValue::Object(&mime),
            ],
        ) {
            Ok(value) => value.z().map_err(|_| jni_failure()),
            Err(_) => {
                let _ = env.exception_clear();
                Err(jni_failure())
            }
        }
    })
}

pub async fn wrap(mwk: &[u8], replace_existing: bool) -> Result<Vec<u8>, PlatformError> {
    request("wrap", mwk, Some(replace_existing)).await
}

pub async fn unwrap(blob: &[u8]) -> Result<Vec<u8>, PlatformError> {
    request("unwrap", blob, None).await
}

async fn request(
    method: &'static str,
    input: &[u8],
    replace_existing: Option<bool>,
) -> Result<Vec<u8>, PlatformError> {
    let callback_id = NEXT_CALLBACK_ID.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::sync_channel(1);
    match pending().lock() {
        Ok(mut slots) => {
            slots.insert(callback_id, sender);
        }
        Err(poisoned) => {
            poisoned.into_inner().insert(callback_id, sender);
        }
    }

    let input = Zeroizing::new(input.to_vec());
    if let Err(error) = with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let array = env
            .byte_array_from_slice(input.as_slice())
            .map_err(|_| jni_failure())?;
        match replace_existing {
            Some(replace_existing) => call_static_void(
                env,
                &class,
                method,
                "([BZJ)V",
                &[
                    JValue::Object(&array),
                    JValue::Bool(u8::from(replace_existing)),
                    JValue::Long(callback_id),
                ],
            ),
            None => call_static_void(
                env,
                &class,
                method,
                "([BJ)V",
                &[JValue::Object(&array), JValue::Long(callback_id)],
            ),
        }
    }) {
        pending_remove(callback_id);
        return Err(error);
    }

    let received =
        tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(CALLBACK_TIMEOUT))
            .await
            .map_err(|_| jni_failure())?;

    match received {
        Ok(BioReply::Ok(bytes)) => Ok(bytes),
        Ok(BioReply::Err(error)) => Err(error),
        Err(_) => {
            pending_remove(callback_id);
            let _ = with_env(|env, context| {
                let class = platform_class(env, &context)?;
                call_static_void(env, &class, "cancel", "(J)V", &[JValue::Long(callback_id)])
            });
            // A prompt that outlives the bridge timeout is reported as a
            // cancellation. Log it so it stays distinguishable from a real
            // user cancel.
            crate::core::log_warn("biometric prompt timed out after 180s; request cancelled");
            Err(PlatformError::new(PlatformErrorCode::UserCancel))
        }
    }
}

pub fn delete_key() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        let removed = env
            .call_static_method(&class, "deleteKey", "()Z", &[])
            .and_then(|value| value.z())
            .map_err(|_| jni_failure())?;
        if removed {
            Ok(())
        } else {
            // The key may still be usable; callers must be able to fail closed.
            Err(jni_failure())
        }
    })
}

pub fn release_back_guard() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let class = platform_class(env, &context)?;
        call_static_void(env, &class, "releaseBackGuard", "()V", &[])
    })
}

fn pending_remove(callback_id: i64) {
    match pending().lock() {
        Ok(mut slots) => {
            slots.remove(&callback_id);
        }
        Err(poisoned) => {
            poisoned.into_inner().remove(&callback_id);
        }
    }
}

fn map_code(code: i32) -> PlatformError {
    let code = match code {
        CODE_USER_CANCEL => PlatformErrorCode::UserCancel,
        CODE_LOCKOUT => PlatformErrorCode::Lockout,
        CODE_LOCKOUT_PERMANENT => PlatformErrorCode::StrongUnavailable,
        CODE_KEY_INVALIDATED => PlatformErrorCode::KeyInvalidated,
        CODE_NO_HARDWARE => PlatformErrorCode::NoHardware,
        CODE_NOT_ENROLLED => PlatformErrorCode::NotEnrolled,
        CODE_NOT_CONFIGURED => PlatformErrorCode::NotConfigured,
        CODE_UNSUPPORTED => PlatformErrorCode::Unsupported,
        CODE_CRYPTO => PlatformErrorCode::CryptoError,
        CODE_INTERNAL => PlatformErrorCode::Internal,
        _ => PlatformErrorCode::Internal,
    };
    let error = PlatformError::new(code);
    if code == PlatformErrorCode::Lockout {
        error.with_retry_after_ms(LOCKOUT_RETRY_AFTER_MS)
    } else {
        error
    }
}

// Called by Kotlin on the main thread after a BiometricPrompt result.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPlatform_nativeComplete(
    env: jni::JNIEnv<'_>,
    _this: JObject<'_>,
    callback_id: jni::sys::jlong,
    code: jni::sys::jint,
    data: JByteArray<'_>,
) {
    let sender = match pending().lock() {
        Ok(mut slots) => slots.remove(&callback_id),
        Err(poisoned) => poisoned.into_inner().remove(&callback_id),
    };
    let Some(sender) = sender else {
        return;
    };
    let reply = if code == CODE_OK {
        if data.as_raw().is_null() {
            BioReply::Err(PlatformError::new(PlatformErrorCode::Internal))
        } else {
            match env.convert_byte_array(&data) {
                Ok(bytes) => BioReply::Ok(bytes),
                Err(_) => BioReply::Err(PlatformError::new(PlatformErrorCode::Internal)),
            }
        }
    } else {
        BioReply::Err(map_code(code))
    };
    let _ = sender.send(reply);
}

struct LifecycleBridge {
    state: Option<crate::core::CoreState>,
    queue: LifecycleEventQueue,
}

/// The `CoreState` lifecycle callbacks talk to. Stored separately from Tauri's
/// managed state so a Kotlin callback that races app setup cannot panic; early
/// signals are buffered until `set_lifecycle_state` and then drained in order.
static LIFECYCLE_BRIDGE: OnceLock<Mutex<LifecycleBridge>> = OnceLock::new();

fn lifecycle_bridge() -> MutexGuard<'static, LifecycleBridge> {
    match LIFECYCLE_BRIDGE
        .get_or_init(|| {
            Mutex::new(LifecycleBridge {
                state: None,
                queue: LifecycleEventQueue::new(),
            })
        })
        .lock()
    {
        Ok(bridge) => bridge,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn drain_lifecycle_events(state: crate::core::CoreState) {
    loop {
        let next = {
            let mut bridge = lifecycle_bridge();
            bridge.queue.next()
        };
        let Some(kind) = next else {
            break;
        };
        state.on_native_app_lifecycle(&kind);
    }
}

/// Registers the core state and drains any early Kotlin lifecycle signals in
/// their original order. Returns true when at least one early event was
/// buffered, so setup can skip the Kotlin foreground catch-up and avoid a
/// duplicate resume signal.
pub(crate) fn set_lifecycle_state(state: crate::core::CoreState) -> bool {
    let (should_drain, had_pending) = {
        let mut bridge = lifecycle_bridge();
        if bridge.state.is_some() {
            return false;
        }
        bridge.state = Some(state.clone());
        let had_pending = bridge.queue.has_pending();
        let should_drain = bridge.queue.mark_ready();
        (should_drain, had_pending)
    };
    if should_drain {
        drain_lifecycle_events(state);
    }
    had_pending
}

fn enqueue_lifecycle_event(kind: String) {
    let outcome = {
        let mut bridge = lifecycle_bridge();
        bridge.queue.enqueue(kind)
    };
    if outcome == EnqueueOutcome::Deliver {
        let state = {
            let bridge = lifecycle_bridge();
            bridge.state.clone()
        };
        if let Some(state) = state {
            drain_lifecycle_events(state);
        }
    }
}

/// Asks Kotlin to post a main-thread foreground replay after setup. The
/// runnable is serialized with `onActivityResumed`/`onActivityPaused`, so it
/// can only send `resume` while the live Activity is still resumed; JNI or
/// Kotlin failures leave AppState fail-closed.
pub(crate) fn request_initial_lifecycle_replay() -> Result<(), PlatformError> {
    with_env(|env, context| {
        let result = (|| -> Result<(), PlatformError> {
            let class = platform_class(env, &context)?;
            env.call_static_method(&class, "replayInitialLifecycle", "()V", &[])
                .map(|_| ())
                .map_err(|_| jni_failure())
        })();
        if result.is_err() {
            // Any failed class lookup or call may leave a pending Java
            // exception; clear it before the setup thread does further JNI.
            let _ = env.exception_clear();
        }
        result
    })
}

struct PushBridge {
    state: Option<crate::core::CoreState>,
    pending_wake: bool,
    pending_wake_message_id: Option<String>,
    pending_token_refresh: bool,
}

/// Buffers native push callbacks that race Rust setup. The token itself is
/// never passed through JNI here: Kotlin stores it privately and Rust reads
/// it later through `PushRegistrar::current_token` when conditions hold.
static PUSH_BRIDGE: OnceLock<Mutex<PushBridge>> = OnceLock::new();

fn push_bridge() -> MutexGuard<'static, PushBridge> {
    match PUSH_BRIDGE
        .get_or_init(|| {
            Mutex::new(PushBridge {
                state: None,
                pending_wake: false,
                pending_wake_message_id: None,
                pending_token_refresh: false,
            })
        })
        .lock()
    {
        Ok(bridge) => bridge,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn enqueue_push_wake(message_id: Option<String>) {
    let message_id = crate::core::normalize_push_message_id(message_id);
    let state = {
        let mut bridge = push_bridge();
        if bridge.state.is_some() {
            bridge.state.clone()
        } else {
            bridge.pending_wake = true;
            if message_id.is_some() {
                bridge.pending_wake_message_id = message_id.clone();
            }
            None
        }
    };
    if let Some(state) = state {
        state.on_native_push_wake(message_id);
    }
}

fn enqueue_push_token_refresh() {
    let state = {
        let mut bridge = push_bridge();
        if bridge.state.is_some() {
            bridge.state.clone()
        } else {
            bridge.pending_token_refresh = true;
            None
        }
    };
    if let Some(state) = state {
        state.on_native_push_token_refreshed();
    }
}

/// Registers the core state for native push callbacks and drains both the
/// in-process buffer and Kotlin's private fallback flags (when a background
/// service called JNI before the library was loaded).
pub(crate) fn attach_push(state: crate::core::CoreState) {
    let (pending_wake, pending_wake_message_id, pending_token_refresh) = {
        let mut bridge = push_bridge();
        if bridge.state.is_none() {
            bridge.state = Some(state.clone());
        }
        let pending_wake = std::mem::take(&mut bridge.pending_wake);
        let pending_wake_message_id = std::mem::take(&mut bridge.pending_wake_message_id);
        let pending_token_refresh = std::mem::take(&mut bridge.pending_token_refresh);
        (pending_wake, pending_wake_message_id, pending_token_refresh)
    };
    if pending_wake {
        state.on_native_push_wake(pending_wake_message_id);
    }
    if pending_token_refresh {
        state.on_native_push_token_refreshed();
    }
    if let Some(raw) = push_consume_pending_wake() {
        state.on_native_push_wake(crate::core::normalize_push_mid(&raw));
    }
    if push_consume_pending("consumePendingTokenRefresh") {
        state.on_native_push_token_refreshed();
    }
}

// Called by Kotlin from FCM onNewToken. No arguments: the token stays in
// Kotlin's private store and is read by Rust's kernel sync only if allowed.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPush_nativePushTokenRefreshed(
    _env: jni::JNIEnv<'_>,
    _this: JObject<'_>,
) {
    enqueue_push_token_refresh();
}

// Called by Kotlin from MainActivity on a notification click. The optional
// `mid` is a canonical 22-char message id or empty; it emits `push-wake` with
// an optional messageId once the core/UI is ready (buffered for cold start).
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPush_nativePushWake(
    mut env: jni::JNIEnv<'_>,
    _this: JObject<'_>,
    mid: JString<'_>,
) {
    let raw = match env.get_string(&mid) {
        Ok(text) => String::from(text),
        Err(_) => {
            let _ = env.exception_clear();
            String::new()
        }
    };
    enqueue_push_wake(crate::core::normalize_push_mid(&raw));
}

// Called by Kotlin on the main thread from the live Activity's
// onResume/onPause/onStop/detach callbacks. No locks or awaits are held across
// this JNI boundary: the callee samples the clock, emits, and spawns any lock
// decision on the blocking pool.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelPlatform_nativeLifecycleEvent(
    mut env: jni::JNIEnv<'_>,
    _this: JObject<'_>,
    kind: JString<'_>,
) {
    let kind = match env.get_string(&kind) {
        Ok(text) => String::from(text),
        Err(_) => {
            // Never return to the JVM with a pending exception; malformed
            // input fails closed to background.
            let _ = env.exception_clear();
            "background".to_owned()
        }
    };
    enqueue_lifecycle_event(kind);
}
