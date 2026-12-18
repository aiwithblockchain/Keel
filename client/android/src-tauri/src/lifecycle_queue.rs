use std::collections::VecDeque;

/// Serializes early native lifecycle signals with the later registration of
/// the core state and with each other. Events that arrive before the state is
/// registered are buffered and drained in arrival order; an event arriving
/// while a drain is running joins the same queue so a pause can never be
/// overtaken by an earlier resume.
#[derive(Debug, Default)]
pub(crate) struct LifecycleEventQueue {
    pending: VecDeque<String>,
    ready: bool,
    dispatching: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EnqueueOutcome {
    /// State is not registered yet; the event waits for `mark_ready`.
    Buffered,
    /// A drain is already running and will deliver this event.
    Queued,
    /// The caller now owns the drain and must call `next` until `None`.
    Deliver,
}

impl LifecycleEventQueue {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn enqueue(&mut self, kind: String) -> EnqueueOutcome {
        self.pending.push_back(kind);
        if !self.ready {
            EnqueueOutcome::Buffered
        } else if self.dispatching {
            EnqueueOutcome::Queued
        } else {
            self.dispatching = true;
            EnqueueOutcome::Deliver
        }
    }

    /// Registers the state. True means the caller must drain the queued
    /// events; false means the queue is empty or another dispatch owns it.
    pub(crate) fn mark_ready(&mut self) -> bool {
        if self.ready {
            return false;
        }
        self.ready = true;
        if self.pending.is_empty() {
            false
        } else {
            self.dispatching = true;
            true
        }
    }

    pub(crate) fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Pops the next event. Returning `None` releases dispatch ownership so a
    /// later enqueue can start a fresh drain.
    pub(crate) fn next(&mut self) -> Option<String> {
        match self.pending.pop_front() {
            Some(kind) => Some(kind),
            None => {
                self.dispatching = false;
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{EnqueueOutcome, LifecycleEventQueue};

    #[test]
    fn buffered_events_drain_in_arrival_order_after_registration() {
        let mut queue = LifecycleEventQueue::new();
        assert_eq!(queue.enqueue("resume".into()), EnqueueOutcome::Buffered);
        assert_eq!(queue.enqueue("background".into()), EnqueueOutcome::Buffered);
        assert_eq!(queue.enqueue("background".into()), EnqueueOutcome::Buffered);
        assert!(queue.has_pending());
        assert!(queue.mark_ready());
        assert_eq!(queue.next().as_deref(), Some("resume"));
        assert_eq!(queue.next().as_deref(), Some("background"));
        assert_eq!(queue.next().as_deref(), Some("background"));
        assert_eq!(queue.next(), None);
    }

    #[test]
    fn event_enqueued_during_drain_joins_the_active_drain_in_order() {
        let mut queue = LifecycleEventQueue::new();
        assert_eq!(queue.enqueue("resume".into()), EnqueueOutcome::Buffered);
        assert!(queue.mark_ready());
        assert_eq!(queue.next().as_deref(), Some("resume"));
        assert_eq!(queue.enqueue("background".into()), EnqueueOutcome::Queued);
        assert_eq!(queue.next().as_deref(), Some("background"));
        assert_eq!(queue.next(), None);
        assert_eq!(queue.enqueue("resume".into()), EnqueueOutcome::Deliver);
        assert_eq!(queue.next().as_deref(), Some("resume"));
        assert_eq!(queue.next(), None);
    }

    #[test]
    fn mark_ready_without_pending_lets_later_events_deliver_immediately() {
        let mut queue = LifecycleEventQueue::new();
        assert!(!queue.has_pending());
        assert!(!queue.mark_ready());
        assert_eq!(queue.enqueue("background".into()), EnqueueOutcome::Deliver);
        assert_eq!(queue.next().as_deref(), Some("background"));
        assert_eq!(queue.next(), None);
    }
}
