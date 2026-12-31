//! JNI calls into `KeelMedia.kt`. Every call blocks the worker thread until
//! the Kotlin side answers; command handlers run these on blocking tasks.

use jni::objects::{JObject, JString, JValue};
use jni::JNIEnv;
use std::path::PathBuf;

use keel_contracts::error::CommandError;
use keel_platform::PlatformError;

use super::{
    display_name_or_none, is_synthetic_picker_display_name, parse_cleanup, parse_converted,
    parse_import, parse_picked_ref, parse_picked_refs, parse_recording, ImportOutcome, Recording,
};
use crate::error;
use crate::platform::android::bridge::{class_by_name, with_env};

const MEDIA_CLASS: &str = "com.huaxia.keel.KeelMedia";
const URI_CLASS: &str = "android/net/Uri";
const STRING_CLASS: &str = "java/lang/String";
/// `android.provider.OpenableColumns.DISPLAY_NAME`.
const DISPLAY_NAME_COLUMN: &str = "_display_name";

fn jni_failure() -> PlatformError {
    PlatformError::new(keel_platform::PlatformErrorCode::Internal)
}

/// One extra JNI argument for the `KeelMedia` static helpers.
enum BridgeArg<'a> {
    Str(&'a str),
    Int(i32),
    Bool(bool),
}

/// Calls a `KeelMedia` static whose arguments are the context followed by the
/// given values, and returns its reply string.
fn call_bridge(
    name: &str,
    signature: &str,
    arguments: &[BridgeArg<'_>],
) -> Result<String, CommandError> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, MEDIA_CLASS)?;
        let mut strings = Vec::new();
        for argument in arguments {
            if let BridgeArg::Str(value) = argument {
                strings.push(env.new_string(*value).map_err(|_| jni_failure())?);
            }
        }
        let mut values: Vec<JValue> = Vec::with_capacity(arguments.len() + 1);
        values.push(JValue::Object(&context));
        let mut string_index = 0usize;
        for argument in arguments {
            match argument {
                BridgeArg::Str(_) => {
                    values.push(JValue::Object(&strings[string_index]));
                    string_index += 1;
                }
                BridgeArg::Int(value) => values.push(JValue::Int(*value)),
                BridgeArg::Bool(value) => values.push(JValue::Bool(u8::from(*value))),
            }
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

/// Calls a `KeelMedia` static whose arguments are the context followed by the
/// given strings, and returns its reply string.
fn call_strings(name: &str, signature: &str, arguments: &[&str]) -> Result<String, CommandError> {
    let values: Vec<BridgeArg<'_>> = arguments
        .iter()
        .map(|argument| BridgeArg::Str(argument))
        .collect();
    call_bridge(name, signature, &values)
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

/// Queries `OpenableColumns.DISPLAY_NAME` on a picked library content URI.
/// Every JNI/ContentResolver failure is swallowed after clearing the pending
/// Java exception so a display-name lookup can never fail the pick. A Photo
/// Picker URI's synthesized `<id>.<ext>` name is omitted so the UI falls back
/// to `Photo` instead of showing an internal picker id.
pub fn display_name(reference: &str) -> Option<String> {
    if !reference.starts_with("content://") {
        return None;
    }
    let name = with_env(|env, context| {
        let result = query_display_name(env, &context, reference);
        if result.is_err() {
            let _ = env.exception_clear();
        }
        Ok(result.unwrap_or(None))
    })
    .ok()
    .flatten()?;
    let name = display_name_or_none(Some(&name))?;
    if is_synthetic_picker_display_name(reference, &name) {
        return None;
    }
    Some(name)
}

fn query_display_name<'local>(
    env: &mut JNIEnv<'local>,
    context: &JObject<'local>,
    reference: &str,
) -> Result<Option<String>, PlatformError> {
    let resolver = env
        .call_method(
            context,
            "getContentResolver",
            "()Landroid/content/ContentResolver;",
            &[],
        )
        .and_then(|value| value.l())
        .map_err(|_| jni_failure())?;
    if resolver.is_null() {
        return Ok(None);
    }

    let uri_class = class_by_name(env, context, URI_CLASS)?;
    let reference_string = env.new_string(reference).map_err(|_| jni_failure())?;
    let uri = env
        .call_static_method(
            &uri_class,
            "parse",
            "(Ljava/lang/String;)Landroid/net/Uri;",
            &[JValue::Object(&reference_string)],
        )
        .and_then(|value| value.l())
        .map_err(|_| jni_failure())?;
    if uri.is_null() {
        return Ok(None);
    }

    let string_class = class_by_name(env, context, STRING_CLASS)?;
    let projection = env
        .new_object_array(1, &string_class, JObject::null())
        .map_err(|_| jni_failure())?;
    let column: JObject = env
        .new_string(DISPLAY_NAME_COLUMN)
        .map_err(|_| jni_failure())?
        .into();
    env.set_object_array_element(&projection, 0, &column)
        .map_err(|_| jni_failure())?;
    let projection: JObject = projection.into();

    let null = JObject::null();
    let cursor = env
        .call_method(
            &resolver,
            "query",
            "(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;",
            &[
                JValue::Object(&uri),
                JValue::Object(&projection),
                JValue::Object(&null),
                JValue::Object(&null),
                JValue::Object(&null),
            ],
        )
        .and_then(|value| value.l())
        .map_err(|_| jni_failure())?;
    if cursor.is_null() {
        return Ok(None);
    }

    let value = read_cursor_display_name(env, &cursor, &column);
    if value.is_err() {
        let _ = env.exception_clear();
    }
    if env.call_method(&cursor, "close", "()V", &[]).is_err() {
        let _ = env.exception_clear();
    }
    value
}

fn read_cursor_display_name<'local>(
    env: &mut JNIEnv<'local>,
    cursor: &JObject<'local>,
    column: &JObject<'local>,
) -> Result<Option<String>, PlatformError> {
    let index = env
        .call_method(
            cursor,
            "getColumnIndex",
            "(Ljava/lang/String;)I",
            &[JValue::Object(column)],
        )
        .and_then(|value| value.i())
        .map_err(|_| jni_failure())?;
    if index < 0 {
        return Ok(None);
    }
    let has_row = env
        .call_method(cursor, "moveToFirst", "()Z", &[])
        .and_then(|value| value.z())
        .map_err(|_| jni_failure())?;
    if !has_row {
        return Ok(None);
    }
    let value = env
        .call_method(
            cursor,
            "getString",
            "(I)Ljava/lang/String;",
            &[JValue::Int(index)],
        )
        .and_then(|value| value.l())
        .map_err(|_| jni_failure())?;
    if value.is_null() {
        return Ok(None);
    }
    let text = read_string(env, &JString::from(value))?;
    Ok(Some(text))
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
        Some(&"BUSY") => Err(error::conflict()),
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

pub fn image_to_jpeg(
    path: &str,
    staged: &str,
    original: bool,
) -> Result<(u32, u32, u64), CommandError> {
    let raw = call_bridge(
        "mediaImageToJpeg",
        "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Z)Ljava/lang/String;",
        &[
            BridgeArg::Str(path),
            BridgeArg::Str(staged),
            BridgeArg::Bool(original),
        ],
    )?;
    parse_converted(&raw)
}

/// Raw reply of `mediaLibraryAlbums` (`OK...` / `FORBIDDEN` / `BUSY` / `ERROR`).
pub fn library_albums() -> Result<String, CommandError> {
    call_strings(
        "mediaLibraryAlbums",
        "(Landroid/content/Context;)Ljava/lang/String;",
        &[],
    )
}

/// Raw reply of `mediaLibraryList` (`OK...` / `FORBIDDEN` / `BUSY` / `INVALID` / `ERROR`).
pub fn library_list(album_id: &str, offset: i32, limit: i32) -> Result<String, CommandError> {
    call_bridge(
        "mediaLibraryList",
        "(Landroid/content/Context;Ljava/lang/String;II)Ljava/lang/String;",
        &[
            BridgeArg::Str(album_id),
            BridgeArg::Int(offset),
            BridgeArg::Int(limit),
        ],
    )
}

/// Raw reply of `mediaLibraryPreview` (`OK<SEP>path` / `FORBIDDEN` / `BUSY` / `INVALID` / `ERROR`).
pub fn library_preview(id: &str) -> Result<String, CommandError> {
    call_strings(
        "mediaLibraryPreview",
        "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;",
        &[id],
    )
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
