//! Pure soft/hard lock policy.
//!
//! The shell owns the monotonic clock used for elapsed time; this module only
//! decides what a given interval means. It reads no clock and makes no
//! platform calls, so it is safe to evaluate on any thread and test directly.

/// How long the app may stay unlocked before the soft lock engages.
pub const SOFT_LOCK_AFTER_MS: u64 = 120_000;

/// Default interval after which the vault must be hard locked.
pub const DEFAULT_HARD_LOCK_MS: u64 = 3_600_000;

/// What the shell should do after evaluating an elapsed interval.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockAction {
    None,
    SoftLock,
    HardLock,
}

/// Decides which lock action an elapsed interval requires.
///
/// The caller computes `elapsed_ms` with its own monotonic clock; this
/// function never reads time. `unlocked` reports whether the vault is
/// currently unlocked — a soft-locked vault still counts as unlocked because
/// only its UI is masked. `soft_locked` suppresses duplicate soft-lock
/// notifications. A vault that is already locked (including hard locked)
/// yields [`LockAction::None`]. Hard lock takes precedence and applies
/// regardless of `soft_lock_gate` or an existing soft lock.
pub fn evaluate_lock(
    elapsed_ms: u64,
    hard_lock_ms: u64,
    soft_lock_gate: bool,
    unlocked: bool,
    soft_locked: bool,
) -> LockAction {
    if !unlocked {
        return LockAction::None;
    }
    if elapsed_ms >= hard_lock_ms {
        LockAction::HardLock
    } else if soft_lock_gate && !soft_locked && elapsed_ms >= SOFT_LOCK_AFTER_MS {
        LockAction::SoftLock
    } else {
        LockAction::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HARD: u64 = DEFAULT_HARD_LOCK_MS;

    fn eval(elapsed_ms: u64, gate: bool) -> LockAction {
        evaluate_lock(elapsed_ms, HARD, gate, true, false)
    }

    #[test]
    fn below_soft_threshold_does_nothing() {
        assert_eq!(eval(0, true), LockAction::None);
        assert_eq!(eval(SOFT_LOCK_AFTER_MS - 1, true), LockAction::None);
    }

    #[test]
    fn soft_threshold_locks_softly() {
        assert_eq!(eval(SOFT_LOCK_AFTER_MS, true), LockAction::SoftLock);
        assert_eq!(eval(HARD - 1, true), LockAction::SoftLock);
    }

    #[test]
    fn hard_threshold_locks_hard() {
        assert_eq!(eval(HARD, true), LockAction::HardLock);
        assert_eq!(eval(HARD + 1, true), LockAction::HardLock);
    }

    #[test]
    fn gate_off_suppresses_soft_but_not_hard() {
        assert_eq!(eval(SOFT_LOCK_AFTER_MS, false), LockAction::None);
        assert_eq!(eval(HARD - 1, false), LockAction::None);
        assert_eq!(eval(HARD, false), LockAction::HardLock);
    }

    #[test]
    fn already_soft_locked_is_not_repeated_but_escalates() {
        assert_eq!(
            evaluate_lock(HARD - 1, HARD, true, true, true),
            LockAction::None
        );
        assert_eq!(
            evaluate_lock(HARD, HARD, true, true, true),
            LockAction::HardLock
        );
    }

    #[test]
    fn locked_vault_never_acts() {
        assert_eq!(evaluate_lock(0, HARD, true, false, false), LockAction::None);
        assert_eq!(
            evaluate_lock(HARD, HARD, true, false, false),
            LockAction::None
        );
        assert_eq!(
            evaluate_lock(HARD + 1, HARD, true, false, true),
            LockAction::None
        );
    }

    #[test]
    fn custom_hard_threshold_is_honoured() {
        assert_eq!(
            evaluate_lock(299_999, 300_000, true, true, false),
            LockAction::SoftLock
        );
        assert_eq!(
            evaluate_lock(300_000, 300_000, true, true, false),
            LockAction::HardLock
        );
        assert_eq!(
            evaluate_lock(300_000, 300_000, false, true, false),
            LockAction::HardLock
        );
    }
}
