//! JNI calls into `KeelMedia.kt`. Every call blocks the worker thread until
//! the Kotlin side answers; command handlers run these on blocking tasks.

use jni::objects::{JString, JValue};
use jni::JNIEnv;
use std::path::PathBuf;

use keel_contracts::error::CommandError;
use keel_platform::PlatformError;

use super::{
    parse_cleanup, parse_image_file, parse_picked_image, parse_picked_images, parse_recording,
    ImageFile, PickedImage, PickedImages, Recording,
};
use crate::error;
use crate::platform::android::bridge::{class_by_name, with_env};

const MEDIA_CLASS: &str = "com.huaxia.keel.KeelMedia";

fn jni_failure() -> PlatformError {
    PlatformError::new(keel_platform::PlatformErrorCode::Internal)
}

fn call_string(
    name: &str,
    signature: &str,
    argument: Option<&str>,
) -> Result<String, CommandError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, MEDIA_CLASS)?;
        let result = match argument {
            Some(value) => {
                let value = env.new_string(value).map_err(|_| jni_failure())?;
                env.call_static_method(
                    &class,
                    name,
                    signature,
                    &[JValue::Object(&context), JValue::Object(&value)],
                )
            }
            None => env.call_static_method(&class, name, signature, &[JValue::Object(&context)]),
        }
        .map_err(|_| jni_failure())?;
        let object = result.l().map_err(|_| jni_failure())?;
        if object.is_null() {
            return Err(jni_failure());
        }
        read_string(env, &JString::from(object))
    })
    .map_err(|_| error::internal())
}

fn call_without_context(name: &str, signature: &str) -> Result<String, CommandError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, MEDIA_CLASS)?;
        let result = env
            .call_static_method(&class, name, signature, &[])
            .map_err(|_| jni_failure())?;
        let object = result.l().map_err(|_| jni_failure())?;
        if object.is_null() {
            return Err(jni_failure());
        }
        read_string(env, &JString::from(object))
    })
    .map_err(|_| error::internal())
}

fn read_string(env: &mut JNIEnv<'_>, value: &JString<'_>) -> Result<String, PlatformError> {
    env.get_string(value)
        .map(String::from)
        .map_err(|_| jni_failure())
}

pub fn pick_image(source: &str) -> Result<Option<PickedImage>, CommandError> {
    // The Kotlin side blocks on the picker result; a cancel arrives as its own
    // status rather than an error.
    let raw = call_string(
        "mediaPickImage",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        Some(source),
    )?;
    parse_picked_image(&raw)
}

pub fn pick_images() -> Result<PickedImages, CommandError> {
    let raw = call_string(
        "mediaPickImages",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        Some("library"),
    )?;
    parse_picked_images(&raw)
}

pub fn record_start() -> Result<(), CommandError> {
    let raw = call_string(
        "mediaRecordStart",
        "(Landroid/content/Context;)Ljava/lang/String;",
        None,
    )?;
    match super::fields(&raw).first() {
        Some(&"OK") => Ok(()),
        // A cancel landed while the permission prompt was up; the recorder was
        // stopped and its file deleted before this call returned.
        Some(&"IDLE") => Ok(()),
        Some(&"DENIED") => Err(error::forbidden()),
        Some(&"BUSY") => Err(error::invalid_input()),
        _ => Err(error::internal()),
    }
}

pub fn record_stop() -> Result<Recording, CommandError> {
    let raw = call_without_context("mediaRecordStop", "()Ljava/lang/String;")?;
    if raw == "IDLE" {
        return Err(error::invalid_input());
    }
    parse_recording(&raw)
}

pub fn record_cancel() -> Result<(), CommandError> {
    let raw = call_without_context("mediaRecordCancel", "()Ljava/lang/String;")?;
    if raw == "OK" {
        Ok(())
    } else {
        Err(error::internal())
    }
}

pub fn image_to_jpeg(path: &str) -> Result<ImageFile, CommandError> {
    let raw = call_string(
        "mediaImageToJpeg",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        Some(path),
    )?;
    parse_image_file(&raw)
}

pub fn cleanup_temp() -> Result<u32, CommandError> {
    let raw = call_string(
        "mediaCleanup",
        "(Landroid/content/Context;)Ljava/lang/String;",
        None,
    )?;
    parse_cleanup(&raw)
}

/// Drafts plus received display copies; lock/exit/startup/fail-closed only.
pub fn cleanup_all() -> Result<u32, CommandError> {
    let raw = call_string(
        "mediaCleanupAll",
        "(Landroid/content/Context;)Ljava/lang/String;",
        None,
    )?;
    parse_cleanup(&raw)
}

/// Received display copies only; explicit logout keeps drafts.
pub fn cleanup_received() -> Result<u32, CommandError> {
    let raw = call_string(
        "mediaCleanupReceived",
        "(Landroid/content/Context;)Ljava/lang/String;",
        None,
    )?;
    parse_cleanup(&raw)
}

/// Kotlin `Context.getDataDir()` — the package data root the kernel creates
/// `media-tmp` under; never the literal `files`.
pub fn data_dir() -> Result<PathBuf, PlatformError> {
    with_env(|env, context| {
        let file = env
            .call_method(&context, "getDataDir", "()Ljava/io/File;", &[])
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
