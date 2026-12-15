//! JNI calls into `KeelMedia.kt`. Every call blocks the worker thread until
//! the Kotlin side answers; command handlers run these on blocking tasks.

use jni::objects::{JString, JValue};
use jni::JNIEnv;
use std::path::PathBuf;

use keel_contracts::error::CommandError;
use keel_platform::PlatformError;

use super::{
    parse_cleanup, parse_converted, parse_import, parse_picked_ref, parse_picked_refs,
    parse_recording, ImportOutcome, Recording,
};
use crate::error;
use crate::platform::android::bridge::{class_by_name, with_env};

const MEDIA_CLASS: &str = "com.huaxia.keel.KeelMedia";

fn jni_failure() -> PlatformError {
    PlatformError::new(keel_platform::PlatformErrorCode::Internal)
}

/// Calls a `KeelMedia` static whose arguments are the context followed by the
/// given strings, and returns its reply string.
fn call_strings(name: &str, signature: &str, arguments: &[&str]) -> Result<String, CommandError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, MEDIA_CLASS)?;
        let strings = arguments
            .iter()
            .map(|argument| env.new_string(*argument).map_err(|_| jni_failure()))
            .collect::<Result<Vec<_>, _>>()?;
        let mut values: Vec<JValue> = Vec::with_capacity(strings.len() + 1);
        values.push(JValue::Object(&context));
        for value in &strings {
            values.push(JValue::Object(value));
        }
        let result = env
            .call_static_method(&class, name, signature, &values)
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

/// Launches the picker or camera and returns the picked reference: a content
/// URI for the library, or the absolute path of the captured placeholder file
/// (or its thumbnail fallback) for the camera. `None` means the user cancelled.
pub fn pick_image(source: &str) -> Result<Option<String>, CommandError> {
    let raw = call_strings(
        "mediaPickImage",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        &[source],
    )?;
    parse_picked_ref(&raw)
}

/// Library multi-select; returns the picked URIs in selection order. A cancel
/// comes back as an empty list.
pub fn pick_images() -> Result<Vec<String>, CommandError> {
    let raw = call_strings(
        "mediaPickImages",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        &["library"],
    )?;
    parse_picked_refs(&raw)
}

/// Copies one picked reference into the staging files the adopt helper made,
/// rendering the preview; a camera placeholder is deleted after the read.
pub fn import_picked(
    reference: &str,
    staged_main: &str,
    staged_preview: &str,
) -> Result<ImportOutcome, CommandError> {
    let raw = call_strings(
        "mediaImport",
        "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
        &[reference, staged_main, staged_preview],
    )?;
    parse_import(&raw)
}

/// `Ok(true)` when the recorder started, `Ok(false)` when a cancel landed
/// while the permission prompt was up (the take was dropped).
pub fn record_start(staged: &str) -> Result<bool, CommandError> {
    let raw = call_strings(
        "mediaRecordStart",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        &[staged],
    )?;
    match super::fields(&raw).first() {
        Some(&"OK") => Ok(true),
        Some(&"IDLE") => Ok(false),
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

pub fn image_to_jpeg(path: &str, staged: &str) -> Result<(u32, u32, u64), CommandError> {
    let raw = call_strings(
        "mediaImageToJpeg",
        "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
        &[path, staged],
    )?;
    parse_converted(&raw)
}

pub fn cleanup_temp() -> Result<u32, CommandError> {
    let raw = call_strings(
        "mediaCleanup",
        "(Landroid/content/Context;)Ljava/lang/String;",
        &[],
    )?;
    parse_cleanup(&raw)
}

/// Drafts plus received display copies; lock/exit/startup/fail-closed only.
pub fn cleanup_all() -> Result<u32, CommandError> {
    let raw = call_strings(
        "mediaCleanupAll",
        "(Landroid/content/Context;)Ljava/lang/String;",
        &[],
    )?;
    parse_cleanup(&raw)
}

/// Received display copies only; explicit logout keeps drafts.
pub fn cleanup_received() -> Result<u32, CommandError> {
    let raw = call_strings(
        "mediaCleanupReceived",
        "(Landroid/content/Context;)Ljava/lang/String;",
        &[],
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
