//! Recorder slot transitions, independent of AVFoundation.
//!
//! The slot is reserved before the microphone permission prompt, so a second
//! start cannot pass the empty check while the first one is still being set
//! up. A cancel that arrives while the prompt is up must not clear that
//! reservation: the in-flight start still owns the recorder it is building.
//! Starting therefore carries a `canceled` flag and the start turns it into a
//! silent cancel instead of an error.

use keel_contracts::error::CommandError;

pub(super) enum Slot<S> {
    Empty,
    Starting { canceled: bool },
    Recording(S),
}

/// Reserves the slot for a start, or reports the refusal as the shared
/// `CONFLICT` code: a second start while one is in flight or recording lost to
/// the first. Both shells answer the same code for this.
pub(super) fn reserve_or_conflict<S>(slot: &mut Slot<S>) -> Result<(), CommandError> {
    if slot.reserve() {
        Ok(())
    } else {
        Err(crate::error::conflict())
    }
}

pub(super) enum FinishStart<S> {
    /// The fresh recorder became the slot's recording.
    Recording,
    /// A cancel arrived while starting; stop and remove the fresh recorder.
    Canceled(S),
    /// The slot was not the reservation this start made.
    Unexpected(S),
}

pub(super) enum Cancel<S> {
    Idle,
    /// A start is in flight; it was marked and owns the cleanup.
    Starting,
    /// A finished recording was taken for cleanup.
    Recording(S),
}

impl<S> Slot<S> {
    pub(super) const fn empty() -> Self {
        Slot::Empty
    }

    /// Reserves the slot for a start; false when it is occupied.
    pub(super) fn reserve(&mut self) -> bool {
        if matches!(self, Slot::Empty) {
            *self = Slot::Starting { canceled: false };
            true
        } else {
            false
        }
    }

    /// Completes the reservation with the freshly built recorder.
    pub(super) fn finish_start(&mut self, state: S) -> FinishStart<S> {
        match std::mem::replace(self, Slot::Empty) {
            Slot::Starting { canceled: true } => FinishStart::Canceled(state),
            Slot::Starting { canceled: false } => {
                *self = Slot::Recording(state);
                FinishStart::Recording
            }
            other => {
                *self = other;
                FinishStart::Unexpected(state)
            }
        }
    }

    /// The build failed (permission refused, encoder error): free the slot.
    pub(super) fn fail_start(&mut self) {
        if matches!(self, Slot::Starting { .. }) {
            *self = Slot::Empty;
        }
    }

    /// Cancels. A recording is returned for cleanup; a reservation is only
    /// marked, so the in-flight start stays the slot's owner.
    pub(super) fn cancel(&mut self) -> Cancel<S> {
        match self {
            Slot::Empty => Cancel::Idle,
            Slot::Starting { canceled } => {
                *canceled = true;
                Cancel::Starting
            }
            Slot::Recording(_) => match std::mem::replace(self, Slot::Empty) {
                Slot::Recording(state) => Cancel::Recording(state),
                _ => unreachable!(),
            },
        }
    }

    /// Takes a finished recording for finalization; a start in flight stays
    /// reserved.
    pub(super) fn take_recording(&mut self) -> Option<S> {
        match std::mem::replace(self, Slot::Empty) {
            Slot::Recording(state) => Some(state),
            other => {
                *self = other;
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn starting() -> Slot<u32> {
        let mut slot = Slot::empty();
        assert!(slot.reserve());
        slot
    }

    #[test]
    fn a_cancel_during_start_finishes_as_a_silent_cancel() {
        let mut slot = starting();
        assert!(matches!(slot.cancel(), Cancel::Starting));
        match slot.finish_start(7) {
            FinishStart::Canceled(state) => assert_eq!(state, 7),
            _ => panic!("expected a silent cancel"),
        }
        // The slot is free again afterwards.
        assert!(slot.reserve());
    }

    #[test]
    fn a_plain_start_becomes_the_recording() {
        let mut slot = starting();
        assert!(matches!(slot.finish_start(7), FinishStart::Recording));
        assert_eq!(slot.take_recording(), Some(7));
        assert!(slot.take_recording().is_none());
    }

    #[test]
    fn a_cancelled_start_can_be_retried() {
        let mut slot = starting();
        slot.cancel();
        let _ = slot.finish_start(7);
        assert!(slot.reserve());
        assert!(matches!(slot.finish_start(8), FinishStart::Recording));
        assert_eq!(slot.take_recording(), Some(8));
    }

    #[test]
    fn a_failed_start_frees_the_slot_for_retry() {
        let mut slot = starting();
        slot.fail_start();
        assert!(slot.reserve());
    }

    #[test]
    fn cancelling_a_recording_returns_it() {
        let mut slot = starting();
        let _ = slot.finish_start(7);
        match slot.cancel() {
            Cancel::Recording(state) => assert_eq!(state, 7),
            _ => panic!("expected the recording back"),
        }
        assert!(matches!(slot.cancel(), Cancel::Idle));
    }

    #[test]
    fn an_occupied_slot_refuses_a_second_start() {
        let mut slot = starting();
        assert!(!slot.reserve());
        slot.fail_start();
        assert!(slot.reserve());
        let _ = slot.finish_start(7);
        // A start while recording is still busy.
        assert!(!slot.reserve());
    }

    #[test]
    fn a_second_start_while_busy_is_a_conflict() {
        let mut slot = starting();
        let refused = match reserve_or_conflict(&mut slot) {
            Err(refused) => refused,
            Ok(()) => panic!("the second start must be refused"),
        };
        assert!(matches!(
            refused.code,
            keel_contracts::error::ErrorCode::Conflict
        ));
        // The refusal leaves the slot owned by the start in flight.
        slot.fail_start();
        assert!(reserve_or_conflict(&mut slot).is_ok());
    }

    #[test]
    fn stopping_never_takes_a_start_in_flight() {
        let mut slot = starting();
        assert!(slot.take_recording().is_none());
        // The reservation survived, so the start still lands.
        assert!(matches!(slot.finish_start(7), FinishStart::Recording));
    }
}
