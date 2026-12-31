//! Non-iOS stand-in so the shell crate keeps compiling and testing on the
//! host. Every operation fails closed: this build has no UIKit/AVFoundation.
//!
//! Host stub only: the iOS device path is covered by `ios.rs`/`phpicker.rs`.
//! The stub ignores the fence handle and returns an error instead of pretending
//! to write, so a host test can never go green as if a draft had been adopted.

use std::path::Path;
use std::sync::Arc;

use keel_contracts::error::CommandError;
use keel_session::StorageGate;

use super::{ImageFile, PickedImage, Recording};
use crate::error;

fn unsupported<T>() -> Result<T, CommandError> {
    Err(error::internal())
}

pub(super) fn pick_image(
    _data_dir: &Path,
    _gate: &StorageGate,
    _source: &str,
) -> Result<Option<PickedImage>, CommandError> {
    unsupported()
}

pub(super) fn pick_images(
    _data_dir: &Path,
    _gate: Arc<StorageGate>,
) -> Result<(Vec<PickedImage>, usize), CommandError> {
    unsupported()
}

pub(super) fn image_to_jpeg(
    _data_dir: &Path,
    _gate: &StorageGate,
    _source: &Path,
    _max_edge: Option<u32>,
    _quality: f64,
) -> Result<ImageFile, CommandError> {
    unsupported()
}

pub(super) fn record_start(_data_dir: &Path, _gate: &StorageGate) -> Result<(), CommandError> {
    unsupported()
}

pub(super) fn record_stop(_gate: &StorageGate) -> Result<Recording, CommandError> {
    unsupported()
}

pub(super) fn record_cancel() -> Result<(), CommandError> {
    unsupported()
}
