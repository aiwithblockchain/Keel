//! Shared serial guard for the system image pickers.
//!
//! `PHPickerViewController` (library, single and multi-select) and
//! `UIImagePickerController` (camera) all present a sheet through the same
//! shell window. A second presentation while one is in flight would stack a
//! sheet over the live one and overwrite the thread-local holder, so both
//! entry points acquire this guard and a concurrent request fails with
//! `Conflict` instead of `Internal`.

use std::sync::atomic::{AtomicBool, Ordering};

use keel_contracts::error::CommandError;

/// One picker or camera sheet in flight at a time.
static PICKER_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

/// RAII ownership of the single picker slot; dropping it releases the slot.
pub(super) struct PickerInFlight;

impl PickerInFlight {
    /// Acquires the slot, or returns `Conflict` when another picker/camera
    /// sheet is already in flight.
    pub(super) fn acquire() -> Result<Self, CommandError> {
        PICKER_IN_FLIGHT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| crate::error::conflict())
    }
}

impl Drop for PickerInFlight {
    fn drop(&mut self) {
        PICKER_IN_FLIGHT.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use keel_contracts::error::ErrorCode;

    use super::PickerInFlight;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn second_acquire_while_held_is_conflict() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let first = PickerInFlight::acquire().expect("the first picker wins the slot");
        let refused = PickerInFlight::acquire()
            .err()
            .expect("a second concurrent picker must be refused");
        assert_eq!(refused.code, ErrorCode::Conflict);
        drop(first);
    }

    #[test]
    fn dropping_the_guard_releases_the_slot_for_the_next_picker() {
        let _serial = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let first = PickerInFlight::acquire().expect("the first picker wins the slot");
        drop(first);
        let second = PickerInFlight::acquire().expect("the slot is free after drop");
        assert_eq!(
            PickerInFlight::acquire()
                .err()
                .expect("the reacquired slot is held")
                .code,
            ErrorCode::Conflict
        );
        drop(second);
        assert!(
            PickerInFlight::acquire().is_ok(),
            "dropping the second guard releases the slot again"
        );
    }

    #[test]
    fn library_and_camera_pickers_share_the_serial_guard() {
        let phpicker = include_str!("phpicker.rs");
        assert_eq!(
            phpicker
                .matches("super::picker_guard::PickerInFlight::acquire()?")
                .count(),
            2,
            "single and multi library picks must acquire the shared picker guard"
        );
        let ios = include_str!("ios.rs");
        let camera_at = ios.find("fn pick_camera(").expect("pick_camera exists");
        let camera = &ios[camera_at..];
        let acquire_at = camera
            .find("super::picker_guard::PickerInFlight::acquire()?")
            .expect("camera must acquire the shared picker guard");
        let authorize_at = camera
            .find("camera_authorized()?")
            .expect("camera_authorized exists");
        assert!(
            acquire_at < authorize_at,
            "camera acquires the shared guard before permission check or presentation"
        );
        assert!(ios.contains("match super::phpicker::pick_image()?"));
        assert!(ios.contains("let batch = super::phpicker::pick_images("));
        assert!(ios.contains(
            "let batch = super::phpicker::pick_images(&super::drafts_dir(data_dir), gate.clone())?;"
        ));
    }
}
