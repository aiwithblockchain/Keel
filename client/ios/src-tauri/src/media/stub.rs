//! Non-iOS stand-in so the shell crate keeps compiling and testing on the
//! host. Every operation fails closed: this build has no UIKit/AVFoundation.

use std::path::Path;

use keel_contracts::error::CommandError;

use super::{ImageFile, PickedImage, Recording};
use crate::error;

fn unsupported<T>() -> Result<T, CommandError> {
    Err(error::internal())
}

pub(super) fn pick_image(
    _data_dir: &Path,
    _source: &str,
) -> Result<Option<PickedImage>, CommandError> {
    unsupported()
}

pub(super) fn pick_images(
    _data_dir: &Path,
) -> Result<(Vec<PickedImage>, usize), CommandError> {
    unsupported()
}

pub(super) fn image_to_jpeg(
    _data_dir: &Path,
    _source: &Path,
    _max_edge: u32,
    _quality: f64,
) -> Result<ImageFile, CommandError> {
    unsupported()
}

pub(super) fn record_start(_data_dir: &Path) -> Result<(), CommandError> {
    unsupported()
}

pub(super) fn record_stop() -> Result<Recording, CommandError> {
    unsupported()
}

pub(super) fn record_cancel() -> Result<(), CommandError> {
    unsupported()
}
