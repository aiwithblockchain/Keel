//! iOS voice output routing shell.
//!
//! The shared UI owns the voice-route state machine and the `<audio>` element;
//! this module applies the iOS audio session route, proximity sensing,
//! interruption/route-change observation and lifecycle suspension. Every output
//! goes through the `voice-route-event` Tauri event; every call failure fails
//! closed and no failure path panics.
//!
//! Feature-gap workaround: `Cargo.toml` does not enable `objc2-ui-kit`'s
//! `UIDevice` feature, so those selectors (`UIDevice.currentDevice`,
//! `userInterfaceIdiom`, proximity monitoring/state) and
//! `overrideOutputAudioPort:error:` are reached through `objc2::msg_send!`.
//! Audio route descriptions use the typed `AVAudioSessionRoute` bindings.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::core::CoreState;

pub const VOICE_ROUTE_EVENT: &str = "voice-route-event";
const SILENT_VOLUME_THRESHOLD: f32 = 0.01;
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
const DISCONNECT_CONFIRM_SAMPLES: u8 = 2;

static APP: OnceLock<AppHandle> = OnceLock::new();
static STATE: Mutex<RouteState> = Mutex::new(RouteState::new());
static ROUTE_GENERATION: AtomicU64 = AtomicU64::new(0);
static NEXT_ROUTE_APPLY_ID: AtomicU64 = AtomicU64::new(0);

const ATTEMPT_PENDING: u8 = 0;
const ATTEMPT_COMMITTED: u8 = 1;
const ATTEMPT_FAILED: u8 = 2;
const ATTEMPT_TIMED_OUT: u8 = 3;

/// Atomically arbitrates a route attempt's terminal outcome: commit, failure
/// event, or the worker's 2s timeout. Exactly one side wins, so an attempt
/// emits at most one terminal result/event and a timed-out attempt can never
/// commit or emit a duplicate failure.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) struct AttemptArbiter {
    state: AtomicU8,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
impl AttemptArbiter {
    pub(crate) const fn new() -> Self {
        Self {
            state: AtomicU8::new(ATTEMPT_PENDING),
        }
    }

    fn try_transition(&self, next: u8) -> bool {
        self.state
            .compare_exchange(ATTEMPT_PENDING, next, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    pub(crate) fn try_commit(&self) -> bool {
        self.try_transition(ATTEMPT_COMMITTED)
    }

    pub(crate) fn try_failure(&self) -> bool {
        self.try_transition(ATTEMPT_FAILED)
    }

    pub(crate) fn try_timeout(&self) -> bool {
        self.try_transition(ATTEMPT_TIMED_OUT)
    }

    pub(crate) fn is_committed(&self) -> bool {
        self.state.load(Ordering::SeqCst) == ATTEMPT_COMMITTED
    }

    pub(crate) fn is_failed(&self) -> bool {
        self.state.load(Ordering::SeqCst) == ATTEMPT_FAILED
    }

    pub(crate) fn is_timed_out(&self) -> bool {
        self.state.load(Ordering::SeqCst) == ATTEMPT_TIMED_OUT
    }
}

/// Serializes AVAudioSession activation/deactivation requests. Only one native
/// or background-queue operation is in flight at a time; later operations wait
/// in FIFO order so a rollback/release deactivate can never be overtaken by a
/// subsequent apply activation.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) struct SerialSessionQueue<T> {
    next_id: u64,
    in_flight_id: Option<u64>,
    pending: VecDeque<(u64, T)>,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SerialSessionComplete<T> {
    Stale,
    Advanced(Option<(u64, T)>),
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
impl<T> SerialSessionQueue<T> {
    pub(crate) const fn new() -> Self {
        Self {
            next_id: 1,
            in_flight_id: None,
            pending: VecDeque::new(),
        }
    }

    /// Enqueues an item; returns it with its id when nothing is in flight so
    /// the caller can dispatch it immediately.
    pub(crate) fn enqueue(&mut self, item: T) -> Option<(u64, T)> {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        if self.in_flight_id.is_none() {
            self.in_flight_id = Some(id);
            Some((id, item))
        } else {
            self.pending.push_back((id, item));
            None
        }
    }

    /// Completes the in-flight item with `id`. A stale or duplicate id is
    /// reported as `Stale` and leaves the queue untouched; otherwise returns
    /// the next item, already marked in flight.
    pub(crate) fn complete(&mut self, id: u64) -> SerialSessionComplete<T> {
        self.advance(id)
    }

    /// Evicts a stuck in-flight item after a timeout, marking its id stale and
    /// advancing to the next pending item. A late callback for the evicted id
    /// then gets `Stale` from `complete` and cannot disturb the new in-flight
    /// operation.
    pub(crate) fn abandon(&mut self, id: u64) -> SerialSessionComplete<T> {
        self.advance(id)
    }

    fn advance(&mut self, id: u64) -> SerialSessionComplete<T> {
        if self.in_flight_id != Some(id) {
            return SerialSessionComplete::Stale;
        }
        self.in_flight_id = None;
        let next = self.pending.pop_front();
        if let Some((next_id, _)) = &next {
            self.in_flight_id = Some(*next_id);
        }
        SerialSessionComplete::Advanced(next)
    }

    pub(crate) fn pending_iter(&self) -> impl Iterator<Item = &(u64, T)> {
        self.pending.iter()
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) trait SessionOpMeta {
    fn is_activation(&self) -> bool;
    fn attempt_id(&self) -> Option<u64>;
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct InFlightSessionMeta {
    pub id: u64,
    pub attempt_id: Option<u64>,
    pub is_activation: bool,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SessionSchedulerEvent<T> {
    /// The in-flight op completed normally; invoke its completion callback
    /// and dispatch the next queued op (already marked in flight).
    Completed(Option<(u64, T)>),
    /// A previously abandoned activation finally called back. The caller may
    /// enqueue a convergence deactivate when no newer active op exists.
    LateAbandonedActivation {
        success: bool,
        has_newer_activation: bool,
        attempt_id: Option<u64>,
    },
    Stale,
}

/// Queue plus in-flight/abandoned bookkeeping for serialized session ops.
/// Only attempt-owned Activate operations are evictable; Deactivate is a
/// barrier and is never dropped by a watchdog/eviction.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) struct SessionScheduler<T> {
    queue: SerialSessionQueue<T>,
    in_flight: Option<InFlightSessionMeta>,
    abandoned_activations: Vec<(u64, Option<u64>)>,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
impl<T: SessionOpMeta> SessionScheduler<T> {
    pub(crate) const fn new() -> Self {
        Self {
            queue: SerialSessionQueue::new(),
            in_flight: None,
            abandoned_activations: Vec::new(),
        }
    }

    pub(crate) fn enqueue(&mut self, item: T) -> Option<(u64, T)> {
        let meta = InFlightSessionMeta {
            id: 0,
            attempt_id: item.attempt_id(),
            is_activation: item.is_activation(),
        };
        let started = self.queue.enqueue(item);
        if let Some((id, _)) = &started {
            self.in_flight = Some(InFlightSessionMeta { id: *id, ..meta });
        }
        started
    }

    fn set_in_flight_for_next(&mut self, next: &Option<(u64, T)>) {
        self.in_flight = next.as_ref().map(|(next_id, item)| InFlightSessionMeta {
            id: *next_id,
            attempt_id: item.attempt_id(),
            is_activation: item.is_activation(),
        });
    }

    pub(crate) fn complete(&mut self, id: u64, success: bool) -> SessionSchedulerEvent<T> {
        if self.in_flight.as_ref().map(|meta| meta.id) == Some(id) {
            self.in_flight = None;
            let next = match self.queue.complete(id) {
                SerialSessionComplete::Advanced(next) => next,
                SerialSessionComplete::Stale => return SessionSchedulerEvent::Stale,
            };
            self.set_in_flight_for_next(&next);
            return SessionSchedulerEvent::Completed(next);
        }
        if let Some(position) = self
            .abandoned_activations
            .iter()
            .position(|(abandoned_id, _)| *abandoned_id == id)
        {
            let (_, attempt_id) = self.abandoned_activations.remove(position);
            return SessionSchedulerEvent::LateAbandonedActivation {
                success,
                has_newer_activation: self.has_newer_activation(),
                attempt_id,
            };
        }
        SessionSchedulerEvent::Stale
    }

    fn has_newer_activation(&self) -> bool {
        self.in_flight
            .as_ref()
            .map(|meta| meta.is_activation)
            .unwrap_or(false)
            || self
                .queue
                .pending_iter()
                .any(|(_, item)| item.is_activation())
    }

    fn abandon_in_flight(&mut self, id: u64) -> Option<Option<(u64, T)>> {
        let meta = self.in_flight?;
        if meta.id != id || !meta.is_activation || meta.attempt_id.is_none() {
            // Deactivate is a barrier and task-less operations cannot be
            // evicted; only attempt-owned activations are evictable.
            return None;
        }
        self.in_flight = None;
        self.abandoned_activations.push((id, meta.attempt_id));
        let next = match self.queue.abandon(id) {
            SerialSessionComplete::Advanced(next) => next,
            SerialSessionComplete::Stale => return None,
        };
        self.set_in_flight_for_next(&next);
        Some(next)
    }

    pub(crate) fn abandon_attempt(&mut self, attempt_id: u64) -> Option<Option<(u64, T)>> {
        let id = match &self.in_flight {
            Some(meta) if meta.is_activation && meta.attempt_id == Some(attempt_id) => meta.id,
            _ => return None,
        };
        self.abandon_in_flight(id)
    }

    pub(crate) fn watchdog_evict(&mut self, id: u64) -> Option<Option<(u64, T)>> {
        self.abandon_in_flight(id)
    }
}

/// A late success from an evicted activation must converge the physical
/// session back to inactive unless a newer activation or a newer committed /
/// applying route attempt owns the session.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn late_activation_requires_deactivate(
    success: bool,
    has_newer_activation: bool,
    route_active: bool,
    applying_attempt: Option<u64>,
    abandoned_attempt_id: Option<u64>,
) -> bool {
    if !success || has_newer_activation || route_active {
        return false;
    }
    match applying_attempt {
        Some(id) if Some(id) != abandoned_attempt_id => false,
        _ => true,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ActivationCompletionAction {
    Continue,
    FailLive,
    RollbackOwned,
    IgnoreStale,
}

/// Decides what an asynchronous AVAudioSession activation completion may do.
/// Only the live attempt that still owns the apply state may continue or fail;
/// stale/late completions never commit, override, sample or emit, and only the
/// owning attempt rolls back its own state (a newer attempt keeps its state).
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn activation_completion_action(
    succeeded: bool,
    entry_generation: u64,
    current_generation: u64,
    cancelled: bool,
    owns_apply: bool,
) -> ActivationCompletionAction {
    if !owns_apply {
        return ActivationCompletionAction::IgnoreStale;
    }
    if route_commit_gate(entry_generation, current_generation, cancelled)
        == RouteCommitGate::Commit
    {
        if succeeded {
            ActivationCompletionAction::Continue
        } else {
            ActivationCompletionAction::FailLive
        }
    } else {
        ActivationCompletionAction::RollbackOwned
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VoiceRoute {
    Earpiece,
    Speaker,
    External,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VoiceRouteChoice {
    Earpiece,
    Speaker,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ExternalAudioRoute {
    None,
    Wired,
    Bluetooth,
    Car,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VoiceRouteFailureReason {
    Unavailable,
    Session,
    Route,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum FormFactor {
    Handset,
    Tablet,
    DesktopWeb,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InterruptionPhase {
    Began,
    Ended,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceRouteCapabilities {
    pub supported: bool,
    pub form_factor: FormFactor,
    pub has_earpiece: bool,
    pub has_proximity: bool,
    pub external: ExternalAudioRoute,
    pub audible: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum VoiceRouteEvent {
    Proximity { near: bool },
    ExternalRoute { external: ExternalAudioRoute },
    Interruption { phase: InterruptionPhase },
    Audibility { audible: bool },
    Suspended,
    RouteApplied {
        route: VoiceRoute,
        external: ExternalAudioRoute,
    },
    RouteFailed {
        requested: VoiceRouteChoice,
        reason: VoiceRouteFailureReason,
    },
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AppliedRoute {
    route: VoiceRoute,
    external: ExternalAudioRoute,
    audible: bool,
}

#[allow(dead_code)] // proximity fields are read by the iOS implementation only
struct RouteState {
    active: bool,
    applying: bool,
    apply_attempt: u64,
    manual_route: Option<VoiceRouteChoice>,
    external: ExternalAudioRoute,
    last_audible: Option<bool>,
    proximity_active: bool,
    last_proximity: Option<bool>,
    session_category: Option<SessionCategory>,
    pending_route_resample: bool,
    pending_disconnect_confirm: bool,
    pending_old_device_unavailable: bool,
    pending_previous_external: Option<ExternalAudioRoute>,
    resample_attempts: u8,
    disconnect_confirm_attempts: u8,
    disconnect_builtin_confirmations: u8,
    resample_scheduled: bool,
}

impl RouteState {
    const fn new() -> Self {
        Self {
            active: false,
            applying: false,
            apply_attempt: 0,
            manual_route: None,
            external: ExternalAudioRoute::None,
            last_audible: None,
            proximity_active: false,
            last_proximity: None,
            session_category: None,
            pending_route_resample: false,
            pending_disconnect_confirm: false,
            pending_old_device_unavailable: false,
            pending_previous_external: None,
            resample_attempts: 0,
            disconnect_confirm_attempts: 0,
            disconnect_builtin_confirmations: 0,
            resample_scheduled: false,
        }
    }
}

fn with_state<T>(action: impl FnOnce(&mut RouteState) -> T) -> T {
    let mut guard = STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    action(&mut guard)
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn bump_route_generation() -> u64 {
    ROUTE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1
}

fn capture_route_generation() -> u64 {
    ROUTE_GENERATION.load(Ordering::SeqCst)
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RouteCommitGate {
    Commit,
    RollbackStale,
}

/// Checks an in-flight route attempt against the release/suspend generation
/// and the per-attempt timeout cancellation flag.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_commit_gate(
    entry_generation: u64,
    current_generation: u64,
    cancelled: bool,
) -> RouteCommitGate {
    if !cancelled && entry_generation == current_generation {
        RouteCommitGate::Commit
    } else {
        RouteCommitGate::RollbackStale
    }
}

/// Proximity may only be enabled by a live attempt while the app is active.
/// It deliberately does not require `state.active`: the frozen UI may call
/// `set_proximity` before `set_route` during an attempt, and release/suspend
/// already bump the generation to reject late enables.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn proximity_enable_allowed(
    entry_generation: u64,
    current_generation: u64,
    cancelled: bool,
    application_active: bool,
) -> bool {
    route_commit_gate(entry_generation, current_generation, cancelled)
        == RouteCommitGate::Commit
        && application_active
}

/// Builds the fixed external-route event order: `externalRoute` first when the
/// external kind changed, then `routeApplied`.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn route_applied_events(
    previous_external: ExternalAudioRoute,
    applied: AppliedRoute,
) -> Vec<VoiceRouteEvent> {
    let mut events = Vec::new();
    if previous_external != applied.external {
        events.push(VoiceRouteEvent::ExternalRoute {
            external: applied.external,
        });
    }
    events.push(VoiceRouteEvent::RouteApplied {
        route: applied.route,
        external: applied.external,
    });
    events
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn next_route_apply_id() -> u64 {
    NEXT_ROUTE_APPLY_ID.fetch_add(1, Ordering::SeqCst) + 1
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn rollback_route_state(state: &mut RouteState) {
    state.active = false;
    state.applying = false;
    state.apply_attempt = 0;
    state.manual_route = None;
    state.last_audible = None;
    state.session_category = None;
    state.pending_route_resample = false;
    state.pending_disconnect_confirm = false;
    state.pending_old_device_unavailable = false;
    state.pending_previous_external = None;
    state.resample_attempts = 0;
    state.disconnect_confirm_attempts = 0;
    state.disconnect_builtin_confirmations = 0;
    state.resample_scheduled = false;
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn clear_proximity_state(state: &mut RouteState) {
    state.proximity_active = false;
    state.last_proximity = None;
}

pub(crate) fn unsupported_capabilities() -> VoiceRouteCapabilities {
    VoiceRouteCapabilities {
        supported: false,
        form_factor: FormFactor::Tablet,
        has_earpiece: false,
        has_proximity: false,
        external: ExternalAudioRoute::None,
        audible: true,
    }
}

/// Builds the capabilities of a live iOS session. `hasEarpiece` and
/// `hasProximity` follow the handset form factor in v1 because iOS exposes no
/// public hardware query for either.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn supported_capabilities(
    form_factor: FormFactor,
    external: ExternalAudioRoute,
    audible: bool,
) -> VoiceRouteCapabilities {
    let handset = matches!(form_factor, FormFactor::Handset);
    VoiceRouteCapabilities {
        supported: true,
        form_factor,
        has_earpiece: handset,
        has_proximity: handset,
        external,
        audible,
    }
}

pub(crate) fn parse_route_choice(value: &str) -> Option<VoiceRouteChoice> {
    match value {
        "earpiece" => Some(VoiceRouteChoice::Earpiece),
        "speaker" => Some(VoiceRouteChoice::Speaker),
        _ => None,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn form_factor_from_idiom(idiom: isize) -> FormFactor {
    match idiom {
        0 => FormFactor::Handset,
        1 => FormFactor::Tablet,
        _ => FormFactor::DesktopWeb,
    }
}

/// Maps the AVAudioSession output port types to the contract's external route
/// kind. Wired wins over Bluetooth, Bluetooth over Car, unknown/built-in ports
/// map to `none`. iOS can report Bluetooth A2DP outputs as `HeadphonesBT`
/// (and HFP routes as `HeadsetBT`) on newer OS versions in addition to the
/// public `BluetoothA2DP`/`BluetoothHFP`/`BluetoothLE` port type names, and
/// the live A2DP port type constant string is `BluetoothA2DPOutput`.
/// Tri-state route sample. Empty `outputs`, a nil route, unrecognized ports or
/// a built-in/unknown mix must never be treated as a confirmed built-in
/// disconnect; only an explicit all-built-in output list reports `Known(None)`.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RouteSample {
    Known(ExternalAudioRoute),
    Unknown,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn classify_route_sample(ports: &[&str]) -> RouteSample {
    let external = classify_external_port_types(ports);
    if external != ExternalAudioRoute::None {
        return RouteSample::Known(external);
    }
    if ports.is_empty() {
        return RouteSample::Unknown;
    }
    let all_builtin = ports.iter().all(|port| {
        matches!(
            *port,
            "BuiltInReceiver" | "BuiltInSpeaker" | "Speaker" | "Receiver"
        )
    });
    if all_builtin {
        RouteSample::Known(ExternalAudioRoute::None)
    } else {
        RouteSample::Unknown
    }
}

/// Merge a fresh sample with prior knowledge. A confirmed external `Known`
/// route updates immediately; `Unknown` and a single built-in sample keep a
/// previously known external route until the transition confirmation window
/// confirms a real disconnect. A built-in sample is only reported as
/// `Known(None)` immediately when no external route was known.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn merge_route_sample(
    sampled: RouteSample,
    known_external: ExternalAudioRoute,
    probed_external: Option<ExternalAudioRoute>,
) -> ExternalAudioRoute {
    match sampled {
        RouteSample::Known(external) if external != ExternalAudioRoute::None => external,
        RouteSample::Known(_) => {
            if known_external != ExternalAudioRoute::None {
                known_external
            } else {
                probed_external.unwrap_or(ExternalAudioRoute::None)
            }
        }
        RouteSample::Unknown => {
            if known_external != ExternalAudioRoute::None {
                known_external
            } else {
                probed_external.unwrap_or(ExternalAudioRoute::None)
            }
        }
    }
}

/// Returns the new external route only for a confirmed immediate change.
/// Unknown never transitions; a built-in sample against a known external is
/// reported as `Known(None)` but must go through disconnect confirmation
/// instead of being emitted as an immediate disconnect.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_sample_change(
    previous: ExternalAudioRoute,
    sampled: RouteSample,
) -> Option<ExternalAudioRoute> {
    match sampled {
        RouteSample::Known(external) if external != previous => Some(external),
        _ => None,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn should_start_disconnect_confirmation(
    known_external: ExternalAudioRoute,
    sampled: RouteSample,
) -> bool {
    known_external != ExternalAudioRoute::None
        && sampled == RouteSample::Known(ExternalAudioRoute::None)
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DisconnectConfirmationDecision {
    ConfirmDisconnect,
    ApplyExternal(ExternalAudioRoute),
    Retry,
    KeepKnown,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn disconnect_transition(
    known_external: ExternalAudioRoute,
    sampled: RouteSample,
    consecutive_builtin: u8,
    unknown_attempts: u8,
    max_attempts: u8,
) -> (DisconnectConfirmationDecision, u8, u8) {
    match sampled {
        RouteSample::Known(external) if external != ExternalAudioRoute::None => (
            DisconnectConfirmationDecision::ApplyExternal(external),
            0,
            0,
        ),
        RouteSample::Known(_) => {
            if known_external != ExternalAudioRoute::None {
                let next_builtin = consecutive_builtin.saturating_add(1);
                if next_builtin >= DISCONNECT_CONFIRM_SAMPLES {
                    (DisconnectConfirmationDecision::ConfirmDisconnect, 0, 0)
                } else {
                    (DisconnectConfirmationDecision::Retry, next_builtin, 0)
                }
            } else {
                (
                    DisconnectConfirmationDecision::ApplyExternal(ExternalAudioRoute::None),
                    0,
                    0,
                )
            }
        }
        RouteSample::Unknown => {
            let next_unknown = unknown_attempts.saturating_add(1);
            if next_unknown >= max_attempts {
                (DisconnectConfirmationDecision::KeepKnown, 0, 0)
            } else {
                (DisconnectConfirmationDecision::Retry, 0, next_unknown)
            }
        }
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[allow(dead_code)]
pub(crate) fn disconnect_confirmation_decision(
    known_external: ExternalAudioRoute,
    sampled: RouteSample,
    consecutive_builtin: u8,
    unknown_attempts: u8,
    max_attempts: u8,
) -> DisconnectConfirmationDecision {
    disconnect_transition(
        known_external,
        sampled,
        consecutive_builtin,
        unknown_attempts,
        max_attempts,
    )
    .0
}

/// Pure transition state machine shared by post-apply sampling, delayed
/// resampling and route-change handling. It never treats `Unknown` as a
/// disconnect and never lets a single built-in sample clear a known/probed
/// external; those only clear after the delayed confirmation window emits
/// `ConfirmDisconnect` (or an explicit `OldDeviceUnavailable` reason).
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RouteTransitionDecision {
    ApplyExternal(ExternalAudioRoute),
    StartDisconnectConfirmation,
    ConfirmDisconnect,
    RetryUnknown,
    KeepKnown,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_transition_decision(
    known_external: ExternalAudioRoute,
    sampled: RouteSample,
    pending_disconnect: bool,
    consecutive_builtin: u8,
    unknown_attempts: u8,
    max_attempts: u8,
) -> RouteTransitionDecision {
    if pending_disconnect {
        return match disconnect_transition(
            known_external,
            sampled,
            consecutive_builtin,
            unknown_attempts,
            max_attempts,
        )
        .0
        {
            DisconnectConfirmationDecision::ConfirmDisconnect => {
                RouteTransitionDecision::ConfirmDisconnect
            }
            DisconnectConfirmationDecision::ApplyExternal(external) => {
                RouteTransitionDecision::ApplyExternal(external)
            }
            DisconnectConfirmationDecision::Retry => RouteTransitionDecision::RetryUnknown,
            DisconnectConfirmationDecision::KeepKnown => RouteTransitionDecision::KeepKnown,
        };
    }
    if should_start_disconnect_confirmation(known_external, sampled) {
        RouteTransitionDecision::StartDisconnectConfirmation
    } else {
        match sampled {
            RouteSample::Known(external) => RouteTransitionDecision::ApplyExternal(external),
            RouteSample::Unknown => RouteTransitionDecision::RetryUnknown,
        }
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RouteSampleOutcome {
    pub(crate) external: ExternalAudioRoute,
    pub(crate) pending_disconnect: bool,
    pub(crate) decision: RouteTransitionDecision,
    pub(crate) consecutive_builtin: u8,
    pub(crate) unknown_attempts: u8,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn apply_route_transition(
    known_external: ExternalAudioRoute,
    probed_external: Option<ExternalAudioRoute>,
    sampled: RouteSample,
    pending_disconnect: bool,
    consecutive_builtin: u8,
    unknown_attempts: u8,
    max_attempts: u8,
) -> RouteSampleOutcome {
    let known_for_transition = if known_external != ExternalAudioRoute::None {
        known_external
    } else {
        probed_external.unwrap_or(ExternalAudioRoute::None)
    };
    let (decision, next_builtin, next_unknown) = if pending_disconnect {
        let (disconnect, builtin, unknown) = disconnect_transition(
            known_for_transition,
            sampled,
            consecutive_builtin,
            unknown_attempts,
            max_attempts,
        );
        let decision = match disconnect {
            DisconnectConfirmationDecision::ConfirmDisconnect => {
                RouteTransitionDecision::ConfirmDisconnect
            }
            DisconnectConfirmationDecision::ApplyExternal(external) => {
                RouteTransitionDecision::ApplyExternal(external)
            }
            DisconnectConfirmationDecision::Retry => RouteTransitionDecision::RetryUnknown,
            DisconnectConfirmationDecision::KeepKnown => RouteTransitionDecision::KeepKnown,
        };
        (decision, builtin, unknown)
    } else {
        let decision = route_transition_decision(
            known_for_transition,
            sampled,
            false,
            0,
            0,
            max_attempts,
        );
        (decision, 0, 0)
    };
    let external = match decision {
        RouteTransitionDecision::ConfirmDisconnect => ExternalAudioRoute::None,
        RouteTransitionDecision::ApplyExternal(external) => external,
        RouteTransitionDecision::StartDisconnectConfirmation
        | RouteTransitionDecision::RetryUnknown
        | RouteTransitionDecision::KeepKnown => {
            merge_route_sample(sampled, known_external, probed_external)
        }
    };
    let pending = matches!(
        decision,
        RouteTransitionDecision::StartDisconnectConfirmation
    ) || (pending_disconnect
        && matches!(decision, RouteTransitionDecision::RetryUnknown));
    RouteSampleOutcome {
        external,
        pending_disconnect: pending,
        decision,
        consecutive_builtin: next_builtin,
        unknown_attempts: next_unknown,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProbeSettleDecision {
    Settle(RouteSample),
    Retry,
}

/// The initial Playback probe may run while A2DP is still attaching and read
/// empty outputs. Retry a bounded number of times only while the sample is
/// Unknown; any Known sample (external or built-in) settles immediately.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn initial_probe_settle_decision(
    sampled: RouteSample,
    retries_used: u8,
    max_retries: u8,
) -> ProbeSettleDecision {
    match sampled {
        RouteSample::Known(_) => ProbeSettleDecision::Settle(sampled),
        RouteSample::Unknown if retries_used >= max_retries => {
            ProbeSettleDecision::Settle(RouteSample::Unknown)
        }
        RouteSample::Unknown => ProbeSettleDecision::Retry,
    }
}

/// A route-change notification may carry the previous route's external kind.
/// It is recovery evidence only for an otherwise Unknown sample when no
/// disconnect confirmation is pending; explicit old-device disconnects and
/// pending disconnect confirmations always use the original sample.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_change_evidence(
    sampled: RouteSample,
    previous_external: Option<ExternalAudioRoute>,
    old_device_unavailable: bool,
    pending_disconnect: bool,
) -> RouteSample {
    if old_device_unavailable || pending_disconnect {
        return sampled;
    }
    match sampled {
        RouteSample::Unknown => match previous_external {
            Some(external) if external != ExternalAudioRoute::None => {
                RouteSample::Known(external)
            }
            _ => RouteSample::Unknown,
        },
        RouteSample::Known(_) => sampled,
    }
}

/// Notification previous-route evidence wins when it names an external route;
/// otherwise fall back to evidence captured while an apply was in flight.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn merge_pending_route_evidence(
    notification_previous: Option<ExternalAudioRoute>,
    pending_previous: Option<ExternalAudioRoute>,
) -> Option<ExternalAudioRoute> {
    match notification_previous {
        Some(external) if external != ExternalAudioRoute::None => Some(external),
        _ => pending_previous.filter(|external| *external != ExternalAudioRoute::None),
    }
}

/// Records route-change evidence while an apply owns the state machine.
/// Explicit old-device disconnects take priority and clear captured previous
/// route evidence; only the initial startup apply captures previous route
/// evidence, and Some(None)/None never erase an already captured external.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn record_applying_route_change(
    state: &mut RouteState,
    old_device_unavailable: bool,
    previous_external: Option<ExternalAudioRoute>,
) {
    let effective_old = old_device_unavailable || state.pending_old_device_unavailable;
    state.pending_route_resample = true;
    if effective_old {
        state.pending_previous_external = None;
        state.pending_old_device_unavailable = state.external != ExternalAudioRoute::None;
    } else if let Some(external) = previous_external {
        if external != ExternalAudioRoute::None && !state.active {
            state.pending_previous_external = Some(external);
        }
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn begin_route_apply_state(state: &mut RouteState) {
    state.pending_route_resample = false;
    state.pending_old_device_unavailable = false;
    state.pending_previous_external = None;
    state.applying = true;
    state.apply_attempt = next_route_apply_id();
}

/// Clears pending route-change evidence when an apply commits or fails
/// without a pending resample; with a pending resample the captured previous
/// external stays in state for the single recheck to consume.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn consume_pending_route_evidence(state: &mut RouteState) -> bool {
    let pending = state.pending_route_resample;
    state.pending_route_resample = false;
    if !pending {
        state.pending_old_device_unavailable = false;
        state.pending_previous_external = None;
    }
    pending
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
fn cancel_route_apply_state(state: &mut RouteState) {
    state.applying = false;
    state.apply_attempt = 0;
    state.pending_route_resample = false;
    state.pending_old_device_unavailable = false;
    state.pending_previous_external = None;
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_recheck_token_live(token: u64, current: u64) -> bool {
    token == current
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn probed_external_from_sample(
    sampled: RouteSample,
) -> Option<ExternalAudioRoute> {
    match sampled {
        RouteSample::Known(external) => Some(external),
        RouteSample::Unknown => None,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EarpieceConfirmDecision {
    Retry,
    UseBuiltIn,
    UseExternal(ExternalAudioRoute),
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn initial_earpiece_confirmation_decision(
    sampled: RouteSample,
    attempts: u8,
    max_attempts: u8,
) -> EarpieceConfirmDecision {
    match sampled {
        RouteSample::Known(external) if external != ExternalAudioRoute::None => {
            EarpieceConfirmDecision::UseExternal(external)
        }
        RouteSample::Known(_) => EarpieceConfirmDecision::UseBuiltIn,
        RouteSample::Unknown if attempts >= max_attempts => {
            EarpieceConfirmDecision::UseBuiltIn
        }
        RouteSample::Unknown => EarpieceConfirmDecision::Retry,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn is_old_device_unavailable_route_reason(reason: isize) -> bool {
    // AVAudioSessionRouteChangeReasonOldDeviceUnavailable == 2
    reason == 2
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SpeakerConfirmDecision {
    Retry,
    UseSpeaker,
    UseExternal(ExternalAudioRoute),
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn initial_speaker_confirmation_decision(
    sampled: RouteSample,
    attempts: u8,
    max_attempts: u8,
) -> SpeakerConfirmDecision {
    match sampled {
        RouteSample::Known(external) if external != ExternalAudioRoute::None => {
            SpeakerConfirmDecision::UseExternal(external)
        }
        RouteSample::Known(_) if attempts >= max_attempts => SpeakerConfirmDecision::UseSpeaker,
        RouteSample::Known(_) => SpeakerConfirmDecision::Retry,
        RouteSample::Unknown if attempts >= max_attempts => {
            SpeakerConfirmDecision::UseSpeaker
        }
        RouteSample::Unknown => SpeakerConfirmDecision::Retry,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn classify_external_port_types(ports: &[&str]) -> ExternalAudioRoute {
    let mut wired = false;
    let mut bluetooth = false;
    let mut car = false;
    for port in ports {
        match *port {
            "Headphones" | "HeadsetMic" | "LineOut" | "USBAudio" | "HDMI" | "DisplayPort"
            | "PCI" | "FireWire" | "AVB" | "Thunderbolt" => wired = true,
            "BluetoothA2DP"
            | "BluetoothA2DPOutput"
            | "BluetoothHFP"
            | "BluetoothLE"
            | "HeadphonesBT"
            | "HeadsetBT" => bluetooth = true,
            "CarAudio" => car = true,
            _ => {}
        }
    }
    if wired {
        ExternalAudioRoute::Wired
    } else if bluetooth {
        ExternalAudioRoute::Bluetooth
    } else if car {
        ExternalAudioRoute::Car
    } else {
        ExternalAudioRoute::None
    }
}

/// `outputVolume <= 0.01` (or a zero volume) is muted; unreadable/NaN values
/// report audible so the iOS ringer switch is never false-reported as muted.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn audible_from_output_volume(volume: f32) -> bool {
    if !volume.is_finite() {
        return true;
    }
    volume > SILENT_VOLUME_THRESHOLD
}

/// The effective route after a successful local route request. An external
/// device always takes priority and is reported as `external`.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_applied_for_request(
    requested: VoiceRouteChoice,
    external: ExternalAudioRoute,
) -> VoiceRoute {
    if external != ExternalAudioRoute::None {
        VoiceRoute::External
    } else {
        match requested {
            VoiceRouteChoice::Earpiece => VoiceRoute::Earpiece,
            VoiceRouteChoice::Speaker => VoiceRoute::Speaker,
        }
    }
}

/// Effective route after an external connection changed. Connecting reports
/// `external`; disconnecting falls back to the handset earpiece or, on a
/// non-handset device, the speaker.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn route_after_external_change(
    external: ExternalAudioRoute,
    form_factor: FormFactor,
) -> VoiceRoute {
    if external != ExternalAudioRoute::None {
        VoiceRoute::External
    } else if matches!(form_factor, FormFactor::Handset) {
        VoiceRoute::Earpiece
    } else {
        VoiceRoute::Speaker
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn should_emit_suspended(was_active: bool) -> bool {
    was_active
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionCategory {
    Playback,
    PlayAndRecord,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionOutputOverride {
    None,
    Speaker,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionApplyPlan {
    /// No audio is playing yet: a mixable Playback activation is allowed to
    /// probe for an external output before choosing the final category.
    ProbePlayback,
    /// Keep the already-active Playback category without reconfiguring or
    /// re-activating it.
    KeepPlayback,
    /// Keep the already-active PlayAndRecord category and only change the
    /// receiver/speaker override. Reconfiguring the category or calling
    /// setActive again while WebKit is playing makes the system interrupt
    /// WebKit's own MediaPlayback session and pauses `<audio>`.
    PlayAndRecordOverride(SessionOutputOverride),
    /// An active session with an unknown category cannot be adjusted without
    /// the risky setCategory/setActive path, so the attempt fails closed.
    FailClosed,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn session_apply_plan(
    requested: VoiceRouteChoice,
    active: bool,
    known_external: ExternalAudioRoute,
    current_category: Option<SessionCategory>,
) -> SessionApplyPlan {
    if !active {
        return SessionApplyPlan::ProbePlayback;
    }
    match requested {
        VoiceRouteChoice::Speaker => match (current_category, known_external) {
            (Some(SessionCategory::Playback), _) => SessionApplyPlan::KeepPlayback,
            (Some(SessionCategory::PlayAndRecord), external)
                if external != ExternalAudioRoute::None =>
            {
                SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
            }
            (Some(SessionCategory::PlayAndRecord), _) => {
                SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::Speaker)
            }
            (None, _) => SessionApplyPlan::FailClosed,
        },
        VoiceRouteChoice::Earpiece => match (current_category, known_external) {
            (Some(SessionCategory::Playback), external)
                if external != ExternalAudioRoute::None =>
            {
                SessionApplyPlan::KeepPlayback
            }
            (Some(SessionCategory::Playback), _) | (None, _) => {
                SessionApplyPlan::FailClosed
            }
            (Some(SessionCategory::PlayAndRecord), _) => {
                SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
            }
        },
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn category_after_probe(
    requested: VoiceRouteChoice,
    external: ExternalAudioRoute,
    handset: bool,
) -> SessionCategory {
    if handset {
        // On a handset every local route (earpiece, speaker, external) stays
        // in PlayAndRecord. The probe only reports the external route; a
        // Bluetooth/wired disconnect then keeps the same category and only
        // uses the receiver default or an override, never a mid-playback
        // category switch that could interrupt WebKit or leak to the speaker.
        return SessionCategory::PlayAndRecord;
    }
    match requested {
        VoiceRouteChoice::Speaker => SessionCategory::Playback,
        VoiceRouteChoice::Earpiece if external != ExternalAudioRoute::None => {
            SessionCategory::Playback
        }
        VoiceRouteChoice::Earpiece => SessionCategory::PlayAndRecord,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn output_override_after_probe(
    _requested: VoiceRouteChoice,
    _category: SessionCategory,
    _external: ExternalAudioRoute,
) -> SessionOutputOverride {
    // Initial apply always starts with override None; a Speaker override is
    // only applied after the transition confirmation window confirms there is
    // no external route.
    SessionOutputOverride::None
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn desired_output_override(
    requested: VoiceRouteChoice,
    category: SessionCategory,
    external: ExternalAudioRoute,
) -> SessionOutputOverride {
    match (requested, category, external) {
        (
            VoiceRouteChoice::Speaker,
            SessionCategory::PlayAndRecord,
            ExternalAudioRoute::None,
        ) => SessionOutputOverride::Speaker,
        _ => SessionOutputOverride::None,
    }
}

/// An external device connecting during active playback must clear a
/// speaker override on a PlayAndRecord session so audio returns to the
/// external route and the UI report stays consistent.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn active_external_connect_override(
    category: SessionCategory,
    external: ExternalAudioRoute,
) -> Option<SessionOutputOverride> {
    match (category, external) {
        (SessionCategory::PlayAndRecord, external) if external != ExternalAudioRoute::None => {
            Some(SessionOutputOverride::None)
        }
        _ => None,
    }
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InterruptionDecision {
    Emit,
}

/// Every AVAudioSession interruption notification must reach the UI. A real
/// call, Siri or another app's audio can have the default reason with no
/// other-audio/secondary-audio hint set at callback time, so hints and reasons
/// must never be used to swallow an interruption. Same-app WebKit preemption
/// is prevented by the mixable route session instead.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn interruption_decision(
    _phase: InterruptionPhase,
    _reason: Option<isize>,
    _other_audio_playing: bool,
    _secondary_audio_hint: bool,
) -> InterruptionDecision {
    InterruptionDecision::Emit
}

pub(crate) fn attach(app: AppHandle) {
    let first = APP.set(app.clone()).is_ok();
    if first {
        imp::install(&app);
    }
}

fn emit(event: VoiceRouteEvent) {
    if let Some(app) = APP.get() {
        let _ = app.emit(VOICE_ROUTE_EVENT, event);
    }
}

#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
fn maybe_emit_audibility(audible: bool) {
    let pending = with_state(|state| {
        if state.last_audible == Some(audible) {
            None
        } else {
            state.last_audible = Some(audible);
            Some(audible)
        }
    });
    if let Some(audible) = pending {
        emit(VoiceRouteEvent::Audibility { audible });
    }
}

fn set_route(app: &AppHandle, raw: &str, entry_generation: u64) -> bool {
    let Some(requested) = parse_route_choice(raw) else {
        return false;
    };
    imp::set_route(app, requested, entry_generation)
}

fn capabilities(app: &AppHandle) -> VoiceRouteCapabilities {
    imp::capabilities(app)
}

fn set_proximity(app: &AppHandle, active: bool, entry_generation: u64) {
    imp::set_proximity(app, active, entry_generation);
}

fn release(app: &AppHandle) {
    imp::release(app, false);
}

/// Called from the Tauri lifecycle hook as a second path to the UIKit
/// background notifications; release is idempotent and emits `suspended` at
/// most once per active session.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn suspend_for_background() {
    if let Some(app) = APP.get().cloned() {
        imp::suspend(&app);
    }
}

#[tauri::command]
pub async fn voice_route_capabilities(app: AppHandle) -> VoiceRouteCapabilities {
    if app
        .state::<CoreState>()
        .command_blocked("voice_route_capabilities")
    {
        return unsupported_capabilities();
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || capabilities(&app))
        .await
        .unwrap_or_else(|_| unsupported_capabilities())
}

#[tauri::command]
pub async fn voice_route_set_route(app: AppHandle, route: String) -> bool {
    if app
        .state::<CoreState>()
        .command_blocked("voice_route_set_route")
    {
        return false;
    }
    let entry_generation = capture_route_generation();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || set_route(&app, &route, entry_generation))
        .await
        .unwrap_or(false)
}

#[tauri::command]
pub async fn voice_route_set_proximity(app: AppHandle, active: bool) {
    if app
        .state::<CoreState>()
        .command_blocked("voice_route_set_proximity")
    {
        return;
    }
    let entry_generation = capture_route_generation();
    let app = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        set_proximity(&app, active, entry_generation)
    })
    .await;
}

#[tauri::command]
pub async fn voice_route_release(app: AppHandle) {
    if app
        .state::<CoreState>()
        .command_blocked("voice_route_release")
    {
        return;
    }
    bump_route_generation();
    let app = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || release(&app)).await;
}

#[cfg(target_os = "ios")]
mod imp {
    use super::*;

    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2::{msg_send, MainThreadMarker};
    use objc2_avf_audio::{
        AVAudioSession, AVAudioSessionActivationOptions, AVAudioSessionCategoryOptions,
        AVAudioSessionCategoryPlayAndRecord, AVAudioSessionCategoryPlayback,
        AVAudioSessionInterruptionNotification, AVAudioSessionInterruptionReasonKey,
        AVAudioSessionInterruptionTypeKey, AVAudioSessionModeDefault,
        AVAudioSessionPortOverride, AVAudioSessionRouteChangeNotification,
        AVAudioSessionRouteChangePreviousRouteKey, AVAudioSessionRouteChangeReasonKey,
        AVAudioSessionRouteDescription, AVAudioSessionSetActiveOptions,
    };
    use objc2_foundation::{
        NSError, NSNotification, NSNotificationCenter, NSNotificationName,
        NSObjectProtocol, NSOperationQueue, NSString,
    };
    use objc2_ui_kit::{
        UIApplication, UIApplicationDidEnterBackgroundNotification, UIApplicationState,
        UIApplicationWillResignActiveNotification,
    };

    // Not enabled by the current objc2-ui-kit feature set (UIDevice feature).
    unsafe extern "C" {
        static UIDeviceProximityStateDidChangeNotification: &'static NSNotificationName;
    }

    const MAIN_ANSWER_TIMEOUT: Duration = Duration::from_secs(2);
    const PROXIMITY_DEBOUNCE_MS: u64 = 120;
    const ROUTE_RESAMPLE_DELAY_MS: u64 = 100;
    const ROUTE_RESAMPLE_MAX_ATTEMPTS: u8 = 3;
    const PROBE_SETTLE_STEP_MS: u64 = 50;
    const PROBE_SETTLE_MAX_RETRIES: u8 = 3;
    const SPEAKER_CONFIRM_STEP_MS: u64 = 50;
    const SPEAKER_CONFIRM_MAX_ATTEMPTS: u8 = 3;

    static PROXIMITY_GEN: AtomicU64 = AtomicU64::new(0);
    static ROUTE_RESAMPLE_GEN: AtomicU64 = AtomicU64::new(0);
    static ROUTE_RECHECK_GEN: AtomicU64 = AtomicU64::new(0);

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum SessionOpKind {
        Activate,
        Deactivate { notify_others: bool },
    }

    type SessionOpCompletion = Box<dyn FnOnce(bool) + Send + 'static>;

    struct QueuedSessionOp {
        kind: SessionOpKind,
        /// Route attempt that requested this activation, used to evict a stuck
        /// in-flight activation on timeout.
        attempt_id: Option<u64>,
        /// Activation ops belonging to a route attempt are skipped when the
        /// attempt is cancelled or its generation is no longer current.
        liveness: Option<(u64, Arc<AtomicBool>)>,
        completion: SessionOpCompletion,
    }

    impl SessionOpMeta for QueuedSessionOp {
        fn is_activation(&self) -> bool {
            matches!(self.kind, SessionOpKind::Activate)
        }

        fn attempt_id(&self) -> Option<u64> {
            self.attempt_id
        }
    }

    static SESSION_SCHEDULER: Mutex<SessionScheduler<QueuedSessionOp>> =
        Mutex::new(SessionScheduler::new());

    thread_local! {
        /// Observer tokens retained for the process lifetime: `releaseAudio`
        /// must not unregister external-route/interruption observation.
        static OBSERVERS: RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> =
            const { RefCell::new(Vec::new()) };
    }

    pub(super) fn install(app: &AppHandle) {
        let app = app.clone();
        let block = RcBlock::new(move || install_on_main(app.clone()));
        // SAFETY: mainQueue is process-wide and the block runs on the main
        // thread, where UIKit/AVFoundation notification registration belongs.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    fn on_main_result<T: Send + 'static>(
        app: &AppHandle,
        action: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        if MainThreadMarker::new().is_some() {
            return Some(action());
        }
        let (tx, rx) = mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(action());
        })
        .ok()?;
        rx.recv_timeout(MAIN_ANSWER_TIMEOUT).ok()
    }

    fn on_main_async(app: &AppHandle, action: impl FnOnce() + Send + 'static) {
        if MainThreadMarker::new().is_some() {
            action();
            return;
        }
        let _ = app.run_on_main_thread(action);
    }

    fn hop_to_main(action: impl FnOnce() + Send + 'static) {
        if MainThreadMarker::new().is_some() {
            action();
            return;
        }
        let slot = Mutex::new(Some(action));
        let block: RcBlock<dyn Fn()> = RcBlock::new(move || {
            if let Some(action) = slot.lock().ok().and_then(|mut slot| slot.take()) {
                action();
            }
        });
        // SAFETY: mainQueue is process-wide and the block owns its closure.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    fn native_activation_available(session: &AVAudioSession) -> bool {
        let selector = objc2::sel!(activateWithOptions:completionHandler:);
        let responds: bool = unsafe { msg_send![session, respondsToSelector: selector] };
        responds
    }

    fn native_deactivation_available(session: &AVAudioSession) -> bool {
        let selector = objc2::sel!(deactivateWithOptions:completionHandler:);
        let responds: bool = unsafe { msg_send![session, respondsToSelector: selector] };
        responds
    }

    fn run_fallback_session_op(kind: SessionOpKind) -> bool {
        let session = unsafe { AVAudioSession::sharedInstance() };
        let (active, options) = match kind {
            SessionOpKind::Activate => (true, AVAudioSessionSetActiveOptions::empty()),
            SessionOpKind::Deactivate { notify_others } => (
                false,
                if notify_others {
                    AVAudioSessionSetActiveOptions::NotifyOthersOnDeactivation
                } else {
                    AVAudioSessionSetActiveOptions::empty()
                },
            ),
        };
        // SAFETY: the fallback worker runs off the main thread; the shared
        // session is a process singleton.
        unsafe { session.setActive_withOptions_error(active, options) }.is_ok()
    }

    fn dispatch_native_session_op(
        session: &AVAudioSession,
        id: u64,
        kind: SessionOpKind,
        completion: SessionOpCompletion,
    ) {
        let slot = Mutex::new(Some(completion));
        let block: RcBlock<dyn Fn(Bool, *mut NSError)> =
            RcBlock::new(move |activated: Bool, _error: *mut NSError| {
                let completion = slot.lock().ok().and_then(|mut slot| slot.take());
                if let Some(completion) = completion {
                    let activated = activated.as_bool();
                    hop_to_main(move || finish_session_op(id, activated, completion));
                }
            });
        match kind {
            SessionOpKind::Activate => {
                // SAFETY: iOS 27+ selector was checked with respondsToSelector;
                // the completion block only forwards the boolean result.
                unsafe {
                    session.activateWithOptions_completionHandler(
                        AVAudioSessionActivationOptions::None,
                        &block,
                    );
                }
            }
            SessionOpKind::Deactivate { notify_others } => {
                let options: usize = usize::from(notify_others);
                // SAFETY: iOS 27+ selector was checked with respondsToSelector;
                // the NSUInteger option is AVAudioSessionDeactivationOptions
                // and the block only forwards the boolean result.
                let _: () = unsafe {
                    msg_send![
                        session,
                        deactivateWithOptions: options,
                        completionHandler: &*block
                    ]
                };
            }
        }
    }

    fn dispatch_fallback_session_op(
        id: u64,
        kind: SessionOpKind,
        completion: SessionOpCompletion,
    ) {
        // The serial queue dispatches at most one op at a time, so a fresh
        // background thread per op keeps FIFO order while allowing a stuck
        // abandoned op to be evicted by a timeout without wedging the queue.
        let slot = Arc::new(Mutex::new(Some(completion)));
        let slot_for_thread = Arc::clone(&slot);
        let spawned = std::thread::Builder::new()
            .name("keel-audio-session".to_string())
            .spawn(move || {
                let ok = run_fallback_session_op(kind);
                let completion = slot_for_thread
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take());
                if let Some(completion) = completion {
                    hop_to_main(move || finish_session_op(id, ok, completion));
                }
            });
        if spawned.is_err() {
            let completion = slot.lock().ok().and_then(|mut slot| slot.take());
            if let Some(completion) = completion {
                finish_session_op(id, false, completion);
            }
        }
    }

    fn dispatch_session_op(id: u64, op: QueuedSessionOp) {
        if MainThreadMarker::new().is_none() {
            hop_to_main(move || dispatch_session_op(id, op));
            return;
        }
        let QueuedSessionOp {
            kind,
            attempt_id,
            liveness,
            completion,
        } = op;
        if let Some((entry_generation, cancelled)) = liveness {
            if !attempt_still_live(entry_generation, cancelled.as_ref()) {
                finish_session_op(id, false, completion);
                return;
            }
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        let native_available = match kind {
            SessionOpKind::Activate => native_activation_available(&session),
            SessionOpKind::Deactivate { .. } => native_deactivation_available(&session),
        };
        if native_available {
            dispatch_native_session_op(&session, id, kind, completion);
        } else {
            dispatch_fallback_session_op(id, kind, completion);
        }
        // Only attempt-owned activations may be evicted on timeout; a
        // Deactivate is a barrier and must never be dropped by the watchdog.
        if matches!(kind, SessionOpKind::Activate) && attempt_id.is_some() {
            arm_session_op_watchdog(id);
        }
    }

    fn arm_session_op_watchdog(id: u64) {
        let _ = std::thread::Builder::new()
            .name("keel-audio-session-watchdog".to_string())
            .spawn(move || {
                std::thread::sleep(MAIN_ANSWER_TIMEOUT);
                hop_to_main(move || evict_session_op_by_id_on_main(id));
            });
    }

    fn finish_session_op(id: u64, ok: bool, completion: SessionOpCompletion) {
        if MainThreadMarker::new().is_none() {
            hop_to_main(move || finish_session_op(id, ok, completion));
            return;
        }
        let outcome = {
            let mut scheduler = SESSION_SCHEDULER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            scheduler.complete(id, ok)
        };
        match outcome {
            SessionSchedulerEvent::Stale => {
                // A duplicate/unrelated callback must not touch the queue or
                // re-enter its completion.
            }
            SessionSchedulerEvent::Completed(next) => {
                // Complete the queue transition before invoking the route
                // completion, so a re-entrant enqueue inside the callback is
                // ordered behind the already-advanced next operation.
                completion(ok);
                if let Some((next_id, next_op)) = next {
                    dispatch_session_op(next_id, next_op);
                }
            }
            SessionSchedulerEvent::LateAbandonedActivation {
                success,
                has_newer_activation,
                attempt_id,
            } => {
                if success {
                    let (route_active, applying_attempt) = with_state(|state| {
                        (
                            state.active,
                            state
                                .applying
                                .then_some(state.apply_attempt)
                                .filter(|attempt| *attempt != 0),
                        )
                    });
                    if late_activation_requires_deactivate(
                        success,
                        has_newer_activation,
                        route_active,
                        applying_attempt,
                        attempt_id,
                    ) {
                        deactivate_session_on_main();
                    }
                }
            }
        }
    }

    /// Evicts the stuck in-flight activation owned by `attempt_id` after its
    /// worker timed out, advancing queued deactivate/activate operations.
    fn evict_in_flight_session_op_for_attempt_on_main(attempt_id: u64) {
        if MainThreadMarker::new().is_none() {
            return;
        }
        let next = {
            let mut scheduler = SESSION_SCHEDULER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            scheduler.abandon_attempt(attempt_id)
        };
        if let Some(Some((next_id, next_op))) = next {
            dispatch_session_op(next_id, next_op);
        }
    }

    fn evict_session_op_by_id_on_main(id: u64) {
        if MainThreadMarker::new().is_none() {
            return;
        }
        let next = {
            let mut scheduler = SESSION_SCHEDULER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            scheduler.watchdog_evict(id)
        };
        if let Some(Some((next_id, next_op))) = next {
            dispatch_session_op(next_id, next_op);
        }
    }

    fn enqueue_session_op(
        kind: SessionOpKind,
        attempt_id: Option<u64>,
        liveness: Option<(u64, Arc<AtomicBool>)>,
        completion: SessionOpCompletion,
    ) {
        if MainThreadMarker::new().is_none() {
            hop_to_main(move || {
                enqueue_session_op(kind, attempt_id, liveness, completion)
            });
            return;
        }
        let item = QueuedSessionOp {
            kind,
            attempt_id,
            liveness,
            completion,
        };
        let start = {
            let mut scheduler = SESSION_SCHEDULER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            scheduler.enqueue(item)
        };
        if let Some((id, op)) = start {
            dispatch_session_op(id, op);
        }
    }

    fn activate_session_async_on_main(
        entry_generation: u64,
        attempt_id: u64,
        cancelled: &Arc<AtomicBool>,
        completion: impl FnOnce(bool) + Send + 'static,
    ) {
        enqueue_session_op(
            SessionOpKind::Activate,
            Some(attempt_id),
            Some((entry_generation, Arc::clone(cancelled))),
            Box::new(completion),
        );
    }

    fn deactivate_session_on_main() {
        enqueue_session_op(
            SessionOpKind::Deactivate { notify_others: true },
            None,
            None,
            Box::new(|_| {}),
        );
    }

    fn install_on_main(_app: AppHandle) {
        let Some(_mtm) = MainThreadMarker::new() else {
            return;
        };
        let center = NSNotificationCenter::defaultCenter();
        let main_queue = NSOperationQueue::mainQueue();

        let route_block = RcBlock::new(move |notification: NonNull<NSNotification>| {
            if MainThreadMarker::new().is_none() {
                return;
            }
            // SAFETY: the notification is live for the duration of the block.
            let notification = unsafe { notification.as_ref() };
            let old_device_unavailable = route_change_reason(notification)
                .map(is_old_device_unavailable_route_reason)
                .unwrap_or(false);
            let previous_external = route_change_previous_external(notification);
            handle_route_change_on_main(old_device_unavailable, previous_external);
        });
        let route_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                AVAudioSessionRouteChangeNotification,
                None,
                Some(&main_queue),
                &route_block,
            )
        };
        let interruption_block = RcBlock::new(move |notification: NonNull<NSNotification>| {
            if MainThreadMarker::new().is_none() {
                return;
            }
            // SAFETY: the notification is live for the duration of the block.
            let notification = unsafe { notification.as_ref() };
            handle_interruption_on_main(notification);
        });
        let interruption_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                AVAudioSessionInterruptionNotification,
                None,
                Some(&main_queue),
                &interruption_block,
            )
        };
        let suspend_block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            if MainThreadMarker::new().is_none() {
                return;
            }
            bump_route_generation();
            release_on_main(true);
        });
        let resign_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(UIApplicationWillResignActiveNotification),
                None,
                Some(&main_queue),
                &suspend_block,
            )
        };
        let background_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(UIApplicationDidEnterBackgroundNotification),
                None,
                Some(&main_queue),
                &suspend_block,
            )
        };
        let proximity_app = _app;
        let proximity_block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            if MainThreadMarker::new().is_none() {
                return;
            }
            schedule_proximity_emit(&proximity_app);
        });
        // SAFETY: the proxy notification constant is an immutable UIKit static.
        let proximity_name = unsafe { UIDeviceProximityStateDidChangeNotification };
        let proximity_token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(proximity_name),
                None,
                Some(&main_queue),
                &proximity_block,
            )
        };

        OBSERVERS.with(|observers| {
            let mut observers = observers.borrow_mut();
            observers.push(route_token);
            observers.push(interruption_token);
            observers.push(resign_token);
            observers.push(background_token);
            observers.push(proximity_token);
        });

        let sample = current_route_sample_on_main();
        invalidate_route_rechecks_on_main();
        with_state(|state| {
            if let RouteSample::Known(external) = sample {
                state.external = external;
            }
            state.last_audible = None;
            state.session_category = None;
            state.pending_route_resample = false;
            state.pending_disconnect_confirm = false;
            state.pending_old_device_unavailable = false;
            state.pending_previous_external = None;
            state.resample_attempts = 0;
            state.disconnect_confirm_attempts = 0;
            state.disconnect_builtin_confirmations = 0;
            state.resample_scheduled = false;
        });
    }

    fn route_change_reason(notification: &NSNotification) -> Option<isize> {
        let user_info = notification.userInfo()?;
        let reason_key = unsafe { AVAudioSessionRouteChangeReasonKey }?;
        let raw: *mut AnyObject =
            unsafe { msg_send![&*user_info, objectForKey: reason_key] };
        if raw.is_null() {
            return None;
        }
        Some(unsafe { msg_send![raw, integerValue] })
    }

    fn route_change_previous_external(
        notification: &NSNotification,
    ) -> Option<ExternalAudioRoute> {
        let user_info = notification.userInfo()?;
        let previous_key = unsafe { AVAudioSessionRouteChangePreviousRouteKey }?;
        let raw: *mut AnyObject =
            unsafe { msg_send![&*user_info, objectForKey: previous_key] };
        if raw.is_null() {
            return None;
        }
        let is_route: bool = unsafe {
            msg_send![
                raw,
                isKindOfClass: objc2::class!(AVAudioSessionRouteDescription)
            ]
        };
        if !is_route {
            return None;
        }
        // SAFETY: the kind check above confirms the Objective-C object is an
        // AVAudioSessionRouteDescription for this notification's lifetime.
        let route: &AVAudioSessionRouteDescription =
            unsafe { &*(raw as *const AVAudioSessionRouteDescription) };
        match route_description_sample(route) {
            RouteSample::Known(external) if external != ExternalAudioRoute::None => Some(external),
            _ => None,
        }
    }

    fn interruption_details(
        notification: &NSNotification,
    ) -> Option<(InterruptionPhase, Option<isize>)> {
        let user_info = notification.userInfo()?;
        // SAFETY: the keys are immutable AVFAudio statics; absent keys return
        // null and are ignored fail-closed.
        let type_key = unsafe { AVAudioSessionInterruptionTypeKey }?;
        let raw: *mut AnyObject = unsafe { msg_send![&*user_info, objectForKey: type_key] };
        if raw.is_null() {
            return None;
        }
        let value: isize = unsafe { msg_send![raw, integerValue] };
        let phase = match value {
            1 => InterruptionPhase::Began,
            0 => InterruptionPhase::Ended,
            _ => return None,
        };
        let reason = unsafe { AVAudioSessionInterruptionReasonKey }.and_then(|key| {
            let raw: *mut AnyObject = unsafe { msg_send![&*user_info, objectForKey: key] };
            if raw.is_null() {
                None
            } else {
                Some(unsafe { msg_send![raw, integerValue] })
            }
        });
        Some((phase, reason))
    }

    fn handle_interruption_on_main(notification: &NSNotification) {
        let Some((phase, reason)) = interruption_details(notification) else {
            return;
        };
        let session = unsafe { AVAudioSession::sharedInstance() };
        // SAFETY: the shared session is queried on the main thread from the
        // notification block, where its audio state reads are valid.
        let other_audio_playing = unsafe { session.isOtherAudioPlaying() };
        let secondary_audio_hint = unsafe { session.secondaryAudioShouldBeSilencedHint() };
        if interruption_decision(phase, reason, other_audio_playing, secondary_audio_hint)
            == InterruptionDecision::Emit
        {
            emit(VoiceRouteEvent::Interruption { phase });
        }
    }

    fn current_device_raw() -> *mut AnyObject {
        // SAFETY: UIDevice is always present once UIKit is loaded; the
        // returned singleton is valid for the process lifetime.
        unsafe { msg_send![objc2::class!(UIDevice), currentDevice] }
    }

    fn current_device_form_factor_on_main() -> FormFactor {
        let device = current_device_raw();
        if device.is_null() {
            return FormFactor::DesktopWeb;
        }
        // SAFETY: userInterfaceIdiom is a readonly NSInteger property.
        let idiom: isize = unsafe { msg_send![device, userInterfaceIdiom] };
        form_factor_from_idiom(idiom)
    }

    fn route_description_sample(route: &AVAudioSessionRouteDescription) -> RouteSample {
        let outputs = unsafe { route.outputs() };
        let count = outputs.count();
        let mut names: Vec<String> = Vec::with_capacity(count.min(16));
        for index in 0..count {
            let port = outputs.objectAtIndex(index);
            let port_type = unsafe { port.portType() };
            names.push(port_type.to_string());
        }
        let borrowed: Vec<&str> = names.iter().map(String::as_str).collect();
        classify_route_sample(&borrowed)
    }

    fn current_route_sample_on_main() -> RouteSample {
        if MainThreadMarker::new().is_none() {
            return RouteSample::Unknown;
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        let route = unsafe { session.currentRoute() };
        route_description_sample(&route)
    }

    fn sample_audibility_on_main() -> bool {
        if MainThreadMarker::new().is_none() {
            return true;
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        let volume = unsafe { session.outputVolume() };
        audible_from_output_volume(volume)
    }

    fn override_output_port_on_main(
        session: &AVAudioSession,
        target: SessionOutputOverride,
    ) -> Result<(), VoiceRouteFailureReason> {
        let mut error: *mut NSError = std::ptr::null_mut();
        let port_override = match target {
            SessionOutputOverride::None => AVAudioSessionPortOverride::None,
            SessionOutputOverride::Speaker => AVAudioSessionPortOverride::Speaker,
        };
        // SAFETY: overrideOutputAudioPort:error: takes the NSUInteger port
        // override plus an optional NSError out-pointer; this raw call keeps
        // the existing explicit error handling.
        let ok: bool = unsafe {
            msg_send![
                session,
                overrideOutputAudioPort: port_override.0,
                error: &mut error
            ]
        };
        if ok {
            Ok(())
        } else {
            Err(VoiceRouteFailureReason::Route)
        }
    }

    fn configure_category_on_main(
        session: &AVAudioSession,
        category: &NSString,
        mode: &NSString,
        options: AVAudioSessionCategoryOptions,
    ) -> Result<(), VoiceRouteFailureReason> {
        unsafe { session.setCategory_mode_options_error(category, mode, options) }
            .map_err(|_| VoiceRouteFailureReason::Session)
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct AppliedSession {
        category: SessionCategory,
        output: SessionOutputOverride,
        /// Probe-known external value; other sources are merged with state.
        probed_external: Option<ExternalAudioRoute>,
        known_external: ExternalAudioRoute,
    }

    fn reconcile_output_override_on_main(
        requested: VoiceRouteChoice,
        category: SessionCategory,
        mut output: SessionOutputOverride,
        mut external: ExternalAudioRoute,
    ) -> Result<(SessionOutputOverride, ExternalAudioRoute), VoiceRouteFailureReason> {
        if category != SessionCategory::PlayAndRecord {
            return Ok((output, external));
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        for _ in 0..3 {
            let desired = desired_output_override(requested, category, external);
            if desired == output {
                return Ok((output, external));
            }
            override_output_port_on_main(&session, desired)?;
            output = desired;
            let sampled = current_route_sample_on_main();
            external = apply_route_transition(
                external,
                None,
                sampled,
                false,
                0,
                0,
                ROUTE_RESAMPLE_MAX_ATTEMPTS,
            )
            .external;
        }
        let desired = desired_output_override(requested, category, external);
        if desired == output {
            Ok((output, external))
        } else {
            Err(VoiceRouteFailureReason::Route)
        }
    }

    /// Applies a plan for an already-active session. KeepPlayback and
    /// PlayAndRecordOverride never reconfigure the category or call setActive
    /// while WebKit is playing; ProbePlayback is only driven by the async
    /// initial flow and fails closed here if it unexpectedly appears.
    fn apply_active_session_choice_on_main(
        plan: SessionApplyPlan,
        known_external: ExternalAudioRoute,
    ) -> Result<AppliedSession, VoiceRouteFailureReason> {
        let _ = unsafe { AVAudioSessionModeDefault }
            .ok_or(VoiceRouteFailureReason::Unavailable)?;
        let _ = unsafe { AVAudioSessionCategoryPlayback }
            .ok_or(VoiceRouteFailureReason::Unavailable)?;
        let _ = unsafe { AVAudioSessionCategoryPlayAndRecord }
            .ok_or(VoiceRouteFailureReason::Unavailable)?;
        let session = unsafe { AVAudioSession::sharedInstance() };
        match plan {
            SessionApplyPlan::KeepPlayback => {
                // The session is already active in Playback; calling
                // setCategory/setActive again while WebKit plays can make the
                // system interrupt WebKit's own MediaPlayback session.
                Ok(AppliedSession {
                    category: SessionCategory::Playback,
                    output: SessionOutputOverride::None,
                    probed_external: None,
                    known_external,
                })
            }
            SessionApplyPlan::PlayAndRecordOverride(output) => {
                // Only change the receiver/speaker override on the already-
                // active PlayAndRecord session; never reconfigure category or
                // call setActive while WebKit is playing.
                override_output_port_on_main(&session, output)?;
                Ok(AppliedSession {
                    category: SessionCategory::PlayAndRecord,
                    output,
                    probed_external: None,
                    known_external,
                })
            }
            SessionApplyPlan::ProbePlayback | SessionApplyPlan::FailClosed => {
                Err(VoiceRouteFailureReason::Session)
            }
        }
    }

    fn attempt_still_live(entry_generation: u64, cancelled: &AtomicBool) -> bool {
        route_commit_gate(
            entry_generation,
            capture_route_generation(),
            cancelled.load(Ordering::SeqCst),
        ) == RouteCommitGate::Commit
    }

    fn cancel_delayed_route_resample_on_main() {
        ROUTE_RESAMPLE_GEN.fetch_add(1, Ordering::SeqCst);
        with_state(|state| state.resample_scheduled = false);
    }

    fn invalidate_route_rechecks_on_main() {
        ROUTE_RECHECK_GEN.fetch_add(1, Ordering::SeqCst);
    }

    fn ensure_delayed_route_resample_on_main() {
        let should_schedule = with_state(|state| {
            if !state.active || state.resample_scheduled {
                false
            } else if state.pending_disconnect_confirm
                || state.resample_attempts < ROUTE_RESAMPLE_MAX_ATTEMPTS
            {
                state.resample_scheduled = true;
                true
            } else {
                false
            }
        });
        if !should_schedule {
            return;
        }
        let generation = ROUTE_RESAMPLE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let spawned = std::thread::Builder::new()
            .name("keel-route-resample".to_string())
            .spawn(move || {
                std::thread::sleep(Duration::from_millis(ROUTE_RESAMPLE_DELAY_MS));
                if ROUTE_RESAMPLE_GEN.load(Ordering::SeqCst) != generation {
                    return;
                }
                let Some(app) = APP.get().cloned() else {
                    if ROUTE_RESAMPLE_GEN.load(Ordering::SeqCst) == generation {
                        with_state(|state| state.resample_scheduled = false);
                    }
                    return;
                };
                if app
                    .run_on_main_thread(move || {
                        if ROUTE_RESAMPLE_GEN.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        delayed_route_resample_on_main(generation);
                    })
                    .is_err()
                    && ROUTE_RESAMPLE_GEN.load(Ordering::SeqCst) == generation
                {
                    with_state(|state| state.resample_scheduled = false);
                }
            });
        if spawned.is_err() {
            with_state(|state| state.resample_scheduled = false);
        }
    }

    fn schedule_immediate_route_recheck_on_main() {
        let token = ROUTE_RECHECK_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let block = RcBlock::new(move || {
            if MainThreadMarker::new().is_none() {
                return;
            }
            if !route_recheck_token_live(token, ROUTE_RECHECK_GEN.load(Ordering::SeqCst)) {
                return;
            }
            handle_route_change_on_main(false, None);
        });
        // SAFETY: mainQueue is process-wide and the block runs on the main
        // thread, where AVAudioSession reads and route events belong.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
    }

    fn clear_route_transition_tracking_on_main() {
        with_state(|state| {
            state.pending_disconnect_confirm = false;
            state.resample_attempts = 0;
            state.disconnect_confirm_attempts = 0;
            state.disconnect_builtin_confirmations = 0;
        });
    }

    fn fail_closed_after_commit_on_main(
        requested: VoiceRouteChoice,
        reason: VoiceRouteFailureReason,
    ) {
        emit(VoiceRouteEvent::RouteFailed { requested, reason });
        bump_route_generation();
        release_on_main(true);
    }

    fn rollback_route_session_on_main() {
        cancel_delayed_route_resample_on_main();
        invalidate_route_rechecks_on_main();
        with_state(rollback_route_state);
        stop_proximity_on_main();
        deactivate_session_on_main();
    }

    fn fail_set_route_on_main(
        requested: VoiceRouteChoice,
        reason: VoiceRouteFailureReason,
        release_session: bool,
        entry_generation: u64,
        cancelled: &AtomicBool,
        arbiter: &AttemptArbiter,
    ) -> bool {
        let live = attempt_still_live(entry_generation, cancelled);
        let claimed = live && arbiter.try_failure();
        if claimed {
            if release_session || !live {
                rollback_route_session_on_main();
            } else {
                let pending = with_state(|state| {
                    state.applying = false;
                    state.apply_attempt = 0;
                    consume_pending_route_evidence(state)
                });
                if pending {
                    schedule_immediate_route_recheck_on_main();
                }
            }
            if live {
                emit(VoiceRouteEvent::RouteFailed { requested, reason });
            }
            return false;
        }
        // Lost arbitration to a timeout (or stale/stale-generation failure):
        // never emit a second RouteFailed. Still fail closed unless commit won.
        if arbiter.is_committed() {
            return false;
        }
        if release_session || !live || arbiter.is_timed_out() {
            rollback_route_session_on_main();
        } else if !arbiter.is_failed() {
            let pending = with_state(|state| {
                state.applying = false;
                state.apply_attempt = 0;
                consume_pending_route_evidence(state)
            });
            if pending {
                schedule_immediate_route_recheck_on_main();
            }
        }
        false
    }

    fn attempt_owns_apply(attempt_id: u64) -> bool {
        with_state(|state| state.applying && state.apply_attempt == attempt_id)
    }

    fn rollback_attempt_if_owner_on_main(attempt_id: u64) {
        if attempt_owns_apply(attempt_id) {
            rollback_route_session_on_main();
        }
    }

    fn finish_route_result(finish: mpsc::Sender<bool>, applied: bool) {
        let _ = finish.send(applied);
    }

    fn on_set_route_timeout_on_main(attempt_id: u64) {
        rollback_attempt_if_owner_on_main(attempt_id);
        evict_in_flight_session_op_for_attempt_on_main(attempt_id);
    }

    fn on_play_and_record_activation_complete_on_main(
        requested: VoiceRouteChoice,
        output: SessionOutputOverride,
        probed_external: Option<ExternalAudioRoute>,
        known_external: ExternalAudioRoute,
        initial_handset_start: bool,
        entry_generation: u64,
        attempt_id: u64,
        cancelled: Arc<AtomicBool>,
        arbiter: Arc<AttemptArbiter>,
        activated: bool,
        finish: mpsc::Sender<bool>,
    ) {
        let owns = attempt_owns_apply(attempt_id);
        let action = activation_completion_action(
            activated,
            entry_generation,
            capture_route_generation(),
            cancelled.load(Ordering::SeqCst),
            owns,
        );
        match action {
            ActivationCompletionAction::Continue => {}
            ActivationCompletionAction::FailLive => {
                let result = fail_set_route_on_main(
                    requested,
                    VoiceRouteFailureReason::Session,
                    true,
                    entry_generation,
                    &cancelled,
                    &arbiter,
                );
                finish_route_result(finish, result);
                return;
            }
            ActivationCompletionAction::RollbackOwned => {
                rollback_route_session_on_main();
                finish_route_result(finish, false);
                return;
            }
            ActivationCompletionAction::IgnoreStale => {
                finish_route_result(finish, false);
                return;
            }
        }
        if !attempt_still_live(entry_generation, &cancelled) {
            rollback_attempt_if_owner_on_main(attempt_id);
            finish_route_result(finish, false);
            return;
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        if let Err(reason) = override_output_port_on_main(&session, output) {
            let result = fail_set_route_on_main(
                requested,
                reason,
                true,
                entry_generation,
                &cancelled,
                &arbiter,
            );
            finish_route_result(finish, result);
            return;
        }
        let applied = AppliedSession {
            category: SessionCategory::PlayAndRecord,
            output,
            probed_external,
            known_external,
        };
        let result = complete_applied_route_on_main(
            requested,
            applied,
            initial_handset_start,
            entry_generation,
            &cancelled,
            attempt_id,
            &arbiter,
        );
        finish_route_result(finish, result);
    }

    fn on_playback_activation_complete_on_main(
        requested: VoiceRouteChoice,
        handset: bool,
        known_external: ExternalAudioRoute,
        initial_handset_start: bool,
        entry_generation: u64,
        attempt_id: u64,
        cancelled: Arc<AtomicBool>,
        arbiter: Arc<AttemptArbiter>,
        activated: bool,
        finish: mpsc::Sender<bool>,
    ) {
        let owns = attempt_owns_apply(attempt_id);
        let action = activation_completion_action(
            activated,
            entry_generation,
            capture_route_generation(),
            cancelled.load(Ordering::SeqCst),
            owns,
        );
        match action {
            ActivationCompletionAction::Continue => {}
            ActivationCompletionAction::FailLive => {
                let result = fail_set_route_on_main(
                    requested,
                    VoiceRouteFailureReason::Session,
                    true,
                    entry_generation,
                    &cancelled,
                    &arbiter,
                );
                finish_route_result(finish, result);
                return;
            }
            ActivationCompletionAction::RollbackOwned => {
                rollback_route_session_on_main();
                finish_route_result(finish, false);
                return;
            }
            ActivationCompletionAction::IgnoreStale => {
                finish_route_result(finish, false);
                return;
            }
        }
        if !attempt_still_live(entry_generation, &cancelled) {
            rollback_attempt_if_owner_on_main(attempt_id);
            finish_route_result(finish, false);
            return;
        }
        // Playback is activated only before audio is playing; on this device
        // it is the reliable window to read HeadphonesBT before the category
        // change. Empty outputs are retried a bounded number of times while
        // A2DP is still settling.
        let mut retries_used = 0u8;
        let probe_sample = loop {
            let sampled = current_route_sample_on_main();
            match initial_probe_settle_decision(
                sampled,
                retries_used,
                PROBE_SETTLE_MAX_RETRIES,
            ) {
                ProbeSettleDecision::Settle(sample) => break sample,
                ProbeSettleDecision::Retry => {
                    std::thread::sleep(Duration::from_millis(PROBE_SETTLE_STEP_MS));
                    if !attempt_still_live(entry_generation, &cancelled) {
                        rollback_attempt_if_owner_on_main(attempt_id);
                        finish_route_result(finish, false);
                        return;
                    }
                    retries_used += 1;
                }
            }
        };
        if !attempt_still_live(entry_generation, &cancelled) {
            rollback_attempt_if_owner_on_main(attempt_id);
            finish_route_result(finish, false);
            return;
        }
        let probed_external = probed_external_from_sample(probe_sample);
        let probe_external = probed_external.unwrap_or(known_external);
        let known_after_probe = apply_route_transition(
            known_external,
            None,
            probe_sample,
            false,
            0,
            0,
            ROUTE_RESAMPLE_MAX_ATTEMPTS,
        )
        .external;
        let category = category_after_probe(requested, probe_external, handset);
        match category {
            SessionCategory::Playback => {
                let applied = AppliedSession {
                    category,
                    output: SessionOutputOverride::None,
                    probed_external,
                    known_external: known_after_probe,
                };
                let result = complete_applied_route_on_main(
                    requested,
                    applied,
                    initial_handset_start,
                    entry_generation,
                    &cancelled,
                    attempt_id,
                    &arbiter,
                );
                finish_route_result(finish, result);
            }
            SessionCategory::PlayAndRecord => {
                let output =
                    output_override_after_probe(requested, category, probe_external);
                let Some(mode) = (unsafe { AVAudioSessionModeDefault }) else {
                    let result = fail_set_route_on_main(
                        requested,
                        VoiceRouteFailureReason::Unavailable,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                };
                let Some(play_and_record) = (unsafe { AVAudioSessionCategoryPlayAndRecord })
                else {
                    let result = fail_set_route_on_main(
                        requested,
                        VoiceRouteFailureReason::Unavailable,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                };
                if !attempt_still_live(entry_generation, &cancelled) {
                    rollback_attempt_if_owner_on_main(attempt_id);
                    finish_route_result(finish, false);
                    return;
                }
                let session = unsafe { AVAudioSession::sharedInstance() };
                // PlayAndRecord does not route A2DP unless explicitly allowed.
                // Only A2DP is enabled here; AllowBluetooth (HFP) stays off so
                // we never preempt an HFP call route.
                if let Err(reason) = configure_category_on_main(
                    &session,
                    play_and_record,
                    mode,
                    AVAudioSessionCategoryOptions::MixWithOthers
                        | AVAudioSessionCategoryOptions::AllowBluetoothA2DP,
                ) {
                    let result = fail_set_route_on_main(
                        requested,
                        reason,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                }
                let cancelled_for_op = Arc::clone(&cancelled);
                let arbiter_for_op = Arc::clone(&arbiter);
                activate_session_async_on_main(
                    entry_generation,
                    attempt_id,
                    &cancelled,
                    move |activated| {
                        on_play_and_record_activation_complete_on_main(
                            requested,
                            output,
                            probed_external,
                            known_after_probe,
                            initial_handset_start,
                            entry_generation,
                            attempt_id,
                            cancelled_for_op,
                            arbiter_for_op,
                            activated,
                            finish,
                        );
                    },
                );
            }
        }
    }

    fn set_route_on_main_start(
        requested: VoiceRouteChoice,
        entry_generation: u64,
        cancelled: Arc<AtomicBool>,
        attempt_id: u64,
        arbiter: Arc<AttemptArbiter>,
        finish: mpsc::Sender<bool>,
    ) {
        if !attempt_still_live(entry_generation, &cancelled) {
            finish_route_result(finish, false);
            return;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            let result = fail_set_route_on_main(
                requested,
                VoiceRouteFailureReason::Other,
                false,
                entry_generation,
                &cancelled,
                &arbiter,
            );
            finish_route_result(finish, result);
            return;
        };
        let application = UIApplication::sharedApplication(mtm);
        if application.applicationState() != UIApplicationState::Active {
            let result = fail_set_route_on_main(
                requested,
                VoiceRouteFailureReason::Session,
                false,
                entry_generation,
                &cancelled,
                &arbiter,
            );
            finish_route_result(finish, result);
            return;
        }
        let form_factor = current_device_form_factor_on_main();
        if matches!(requested, VoiceRouteChoice::Earpiece)
            && !matches!(form_factor, FormFactor::Handset)
        {
            let result = fail_set_route_on_main(
                requested,
                VoiceRouteFailureReason::Unavailable,
                false,
                entry_generation,
                &cancelled,
                &arbiter,
            );
            finish_route_result(finish, result);
            return;
        }
        if !attempt_still_live(entry_generation, &cancelled) {
            finish_route_result(finish, false);
            return;
        }
        let handset = matches!(form_factor, FormFactor::Handset);
        let (active, known_external, current_category) = with_state(|state| {
            (state.active, state.external, state.session_category)
        });
        let plan = session_apply_plan(requested, active, known_external, current_category);
        let initial_handset_start = !active && handset;
        invalidate_route_rechecks_on_main();
        with_state(|state| {
            begin_route_apply_state(state);
            state.apply_attempt = attempt_id;
        });
        match plan {
            SessionApplyPlan::ProbePlayback => {
                let Some(mode) = (unsafe { AVAudioSessionModeDefault }) else {
                    let result = fail_set_route_on_main(
                        requested,
                        VoiceRouteFailureReason::Unavailable,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                };
                let Some(playback) = (unsafe { AVAudioSessionCategoryPlayback }) else {
                    let result = fail_set_route_on_main(
                        requested,
                        VoiceRouteFailureReason::Unavailable,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                };
                if unsafe { AVAudioSessionCategoryPlayAndRecord }.is_none() {
                    let result = fail_set_route_on_main(
                        requested,
                        VoiceRouteFailureReason::Unavailable,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                }
                if !attempt_still_live(entry_generation, &cancelled) {
                    rollback_attempt_if_owner_on_main(attempt_id);
                    finish_route_result(finish, false);
                    return;
                }
                let session = unsafe { AVAudioSession::sharedInstance() };
                // MixWithOthers keeps this route-holding session alive while
                // the same-app WKWebView GPU process starts its MediaPlayback
                // session; without it WebKit preempts us and our interruption
                // event pauses the UI before any sound is heard.
                if let Err(reason) = configure_category_on_main(
                    &session,
                    playback,
                    mode,
                    AVAudioSessionCategoryOptions::MixWithOthers,
                ) {
                    let result = fail_set_route_on_main(
                        requested,
                        reason,
                        true,
                        entry_generation,
                        &cancelled,
                        &arbiter,
                    );
                    finish_route_result(finish, result);
                    return;
                }
                let cancelled_for_op = Arc::clone(&cancelled);
                let arbiter_for_op = Arc::clone(&arbiter);
                activate_session_async_on_main(
                    entry_generation,
                    attempt_id,
                    &cancelled,
                    move |activated| {
                        on_playback_activation_complete_on_main(
                            requested,
                            handset,
                            known_external,
                            initial_handset_start,
                            entry_generation,
                            attempt_id,
                            cancelled_for_op,
                            arbiter_for_op,
                            activated,
                            finish,
                        );
                    },
                );
            }
            plan => {
                match apply_active_session_choice_on_main(plan, known_external) {
                    Ok(applied) => {
                        let result = complete_applied_route_on_main(
                            requested,
                            applied,
                            initial_handset_start,
                            entry_generation,
                            &cancelled,
                            attempt_id,
                            &arbiter,
                        );
                        finish_route_result(finish, result);
                    }
                    Err(reason) => {
                        let result = fail_set_route_on_main(
                            requested,
                            reason,
                            true,
                            entry_generation,
                            &cancelled,
                            &arbiter,
                        );
                        finish_route_result(finish, result);
                    }
                }
            }
        }
    }

    fn complete_applied_route_on_main(
        requested: VoiceRouteChoice,
        applied: AppliedSession,
        initial_handset_start: bool,
        entry_generation: u64,
        cancelled: &AtomicBool,
        attempt_id: u64,
        arbiter: &AttemptArbiter,
    ) -> bool {
        if !attempt_still_live(entry_generation, cancelled) {
            rollback_attempt_if_owner_on_main(attempt_id);
            return false;
        }
        let mut sampled = current_route_sample_on_main();
        let external = apply_route_transition(
            applied.known_external,
            applied.probed_external,
            sampled,
            false,
            0,
            0,
            ROUTE_RESAMPLE_MAX_ATTEMPTS,
        )
        .external;
        if initial_handset_start
            && applied.category == SessionCategory::PlayAndRecord
            && external == ExternalAudioRoute::None
            && (matches!(requested, VoiceRouteChoice::Speaker)
                || matches!(sampled, RouteSample::Unknown))
        {
            // Speaker waits the full bounded window before applying Speaker.
            // Earpiece waits only when the post-apply sample is Unknown; if
            // Unknown persists to the end, continue with the applied
            // PlayAndRecord route (override None) rather than releasing a
            // legitimate playback attempt.
            let mut resolved = false;
            for attempt in 1..=SPEAKER_CONFIRM_MAX_ATTEMPTS {
                std::thread::sleep(Duration::from_millis(SPEAKER_CONFIRM_STEP_MS));
                if !attempt_still_live(entry_generation, cancelled) {
                    rollback_attempt_if_owner_on_main(attempt_id);
                    return false;
                }
                let next_sample = current_route_sample_on_main();
                sampled = next_sample;
                match requested {
                    VoiceRouteChoice::Speaker => {
                        match initial_speaker_confirmation_decision(
                            next_sample,
                            attempt,
                            SPEAKER_CONFIRM_MAX_ATTEMPTS,
                        ) {
                            SpeakerConfirmDecision::Retry => continue,
                            SpeakerConfirmDecision::UseSpeaker => {
                                resolved = true;
                                break;
                            }
                            SpeakerConfirmDecision::UseExternal(_) => {
                                resolved = true;
                                break;
                            }
                        }
                    }
                    VoiceRouteChoice::Earpiece => {
                        match initial_earpiece_confirmation_decision(
                            next_sample,
                            attempt,
                            SPEAKER_CONFIRM_MAX_ATTEMPTS,
                        ) {
                            EarpieceConfirmDecision::Retry => continue,
                            EarpieceConfirmDecision::UseBuiltIn => {
                                resolved = true;
                                break;
                            }
                            EarpieceConfirmDecision::UseExternal(_) => {
                                resolved = true;
                                break;
                            }
                        }
                    }
                }
            }
            if !resolved {
                return fail_set_route_on_main(
                    requested,
                    VoiceRouteFailureReason::Route,
                    true,
                    entry_generation,
                    cancelled,
                    arbiter,
                );
            }
        }
        let transition = apply_route_transition(
            applied.known_external,
            applied.probed_external,
            sampled,
            false,
            0,
            0,
            ROUTE_RESAMPLE_MAX_ATTEMPTS,
        );
        let mut external = transition.external;
        let pending_disconnect = transition.pending_disconnect;
        match reconcile_output_override_on_main(
            requested,
            applied.category,
            applied.output,
            external,
        ) {
            Ok((_, reconciled_external)) => external = reconciled_external,
            Err(reason) => {
                return fail_set_route_on_main(
                    requested,
                    reason,
                    true,
                    entry_generation,
                    cancelled,
                    arbiter,
                );
            }
        }
        let category = applied.category;
        let audible = sample_audibility_on_main();
        if external != ExternalAudioRoute::None {
            // An external device takes priority over the earpiece proximity
            // shield; keep it off even if the UI's proximity-enable call
            // raced with this route attempt.
            stop_proximity_on_main();
        }
        if !attempt_still_live(entry_generation, cancelled) {
            rollback_attempt_if_owner_on_main(attempt_id);
            return false;
        }
        // Atomic commit/timeout arbitration: if the worker's 2s timeout won
        // the race, do not commit state, emit RouteApplied, or leave the
        // native session active. If commit wins, the worker returns success
        // and does not emit RouteFailed.
        if !arbiter.try_commit() {
            rollback_attempt_if_owner_on_main(attempt_id);
            return false;
        }
        let applied = AppliedRoute {
            route: route_applied_for_request(requested, external),
            external,
            audible,
        };
        let previous_external = with_state(|state| state.external);
        let events = route_applied_events(previous_external, applied);
        let needs_delayed = initial_handset_start
            || matches!(sampled, RouteSample::Unknown)
            || pending_disconnect;
        cancel_delayed_route_resample_on_main();
        let pending_recheck = with_state(|state| {
            state.active = true;
            state.applying = false;
            state.apply_attempt = 0;
            state.manual_route = Some(requested);
            state.external = applied.external;
            state.last_audible = None;
            state.session_category = Some(category);
            state.pending_disconnect_confirm = pending_disconnect;
            state.resample_attempts = 0;
            state.disconnect_confirm_attempts = 0;
            state.disconnect_builtin_confirmations = 0;
            state.resample_scheduled = false;
            consume_pending_route_evidence(state)
        });
        for event in events {
            emit(event);
        }
        maybe_emit_audibility(applied.audible);
        if pending_recheck {
            schedule_immediate_route_recheck_on_main();
        }
        if needs_delayed {
            ensure_delayed_route_resample_on_main();
        }
        true
    }

    pub(super) fn set_route(
        app: &AppHandle,
        requested: VoiceRouteChoice,
        entry_generation: u64,
    ) -> bool {
        let cancelled = Arc::new(AtomicBool::new(false));
        let attempt_id = next_route_apply_id();
        let arbiter = Arc::new(AttemptArbiter::new());
        let (finish, result) = mpsc::channel::<bool>();
        let cancelled_for_main = Arc::clone(&cancelled);
        let arbiter_for_main = Arc::clone(&arbiter);
        let scheduled = app.run_on_main_thread(move || {
            set_route_on_main_start(
                requested,
                entry_generation,
                cancelled_for_main,
                attempt_id,
                arbiter_for_main,
                finish,
            );
        });
        if scheduled.is_err() {
            cancelled.store(true, Ordering::SeqCst);
            if route_commit_gate(entry_generation, capture_route_generation(), false)
                == RouteCommitGate::RollbackStale
            {
                return false;
            }
            emit(VoiceRouteEvent::RouteFailed {
                requested,
                reason: VoiceRouteFailureReason::Other,
            });
            return false;
        }
        match result.recv_timeout(MAIN_ANSWER_TIMEOUT) {
            Ok(applied) => applied,
            Err(_) => {
                if arbiter.try_timeout() {
                    cancelled.store(true, Ordering::SeqCst);
                    let timeout_app = app.clone();
                    let _ = timeout_app.run_on_main_thread(move || {
                        on_set_route_timeout_on_main(attempt_id);
                    });
                    if route_commit_gate(entry_generation, capture_route_generation(), false)
                        == RouteCommitGate::RollbackStale
                    {
                        return false;
                    }
                    emit(VoiceRouteEvent::RouteFailed {
                        requested,
                        reason: VoiceRouteFailureReason::Other,
                    });
                    false
                } else if arbiter.is_committed() || arbiter.is_failed() {
                    // Commit/failure won the arbitration at the timeout
                    // boundary; wait for the single terminal result and do
                    // not emit a duplicate RouteFailed(Other).
                    result.recv().unwrap_or(false)
                } else {
                    false
                }
            }
        }
    }

    fn capabilities_on_main() -> VoiceRouteCapabilities {
        if MainThreadMarker::new().is_none() {
            return unsupported_capabilities();
        }
        let categories_available = unsafe {
            AVAudioSessionCategoryPlayback.is_some()
                && AVAudioSessionCategoryPlayAndRecord.is_some()
                && AVAudioSessionModeDefault.is_some()
        };
        if !categories_available {
            return unsupported_capabilities();
        }
        let form_factor = current_device_form_factor_on_main();
        let sample = current_route_sample_on_main();
        let audible = sample_audibility_on_main();
        let external = with_state(|state| {
            if !state.applying {
                if let RouteSample::Known(external) = sample {
                    state.external = external;
                }
            }
            state.external
        });
        supported_capabilities(form_factor, external, audible)
    }

    pub(super) fn capabilities(app: &AppHandle) -> VoiceRouteCapabilities {
        on_main_result(app, capabilities_on_main).unwrap_or_else(unsupported_capabilities)
    }

    fn handle_route_change_on_main(
        old_device_unavailable: bool,
        previous_external: Option<ExternalAudioRoute>,
    ) {
        if MainThreadMarker::new().is_none() {
            return;
        }
        let applying = with_state(|state| state.applying);
        if applying {
            // Remember route-change evidence while apply owns the state
            // machine; the commit/failure path schedules a single recheck.
            with_state(|state| {
                record_applying_route_change(
                    state,
                    old_device_unavailable,
                    previous_external,
                );
            });
            return;
        }
        let pending_old = with_state(|state| {
            let pending = state.pending_old_device_unavailable;
            state.pending_old_device_unavailable = false;
            pending
        });
        let old_device_unavailable = old_device_unavailable || pending_old;
        let sampled = current_route_sample_on_main();
        let (known_external, pending_disconnect, pending_previous_external) =
            with_state(|state| {
                (
                    state.external,
                    state.pending_disconnect_confirm,
                    state.pending_previous_external.take(),
                )
            });
        let previous_external = merge_pending_route_evidence(
            previous_external,
            pending_previous_external,
        );
        if old_device_unavailable
            && known_external != ExternalAudioRoute::None
            && !matches!(
                sampled,
                RouteSample::Known(external) if external != ExternalAudioRoute::None
            )
        {
            // An explicit OldDeviceUnavailable route change may confirm the
            // disconnect directly even when the port sample is Unknown.
            clear_route_transition_tracking_on_main();
            cancel_delayed_route_resample_on_main();
            handle_known_external_change_on_main(ExternalAudioRoute::None);
            return;
        }
        if pending_disconnect {
            match sampled {
                RouteSample::Known(external) if external != ExternalAudioRoute::None => {
                    clear_route_transition_tracking_on_main();
                    cancel_delayed_route_resample_on_main();
                    handle_known_external_change_on_main(external);
                }
                RouteSample::Unknown => {
                    // A fresh route event gets a fresh bounded retry window
                    // and interrupts any consecutive built-in confirmation.
                    with_state(|state| {
                        state.resample_attempts = 0;
                        state.disconnect_builtin_confirmations = 0;
                    });
                    ensure_delayed_route_resample_on_main();
                }
                RouteSample::Known(_) => ensure_delayed_route_resample_on_main(),
            }
            return;
        }
        let effective_sample = route_change_evidence(
            sampled,
            previous_external,
            old_device_unavailable,
            pending_disconnect,
        );
        let outcome = apply_route_transition(
            known_external,
            None,
            effective_sample,
            false,
            0,
            0,
            ROUTE_RESAMPLE_MAX_ATTEMPTS,
        );
        match outcome.decision {
            RouteTransitionDecision::StartDisconnectConfirmation => {
                // A built-in sample while an external route is known may be
                // the Playback->PlayAndRecord transient. Keep the known
                // external and confirm after a bounded delay before emitting
                // disconnect.
                with_state(|state| {
                    state.pending_disconnect_confirm = true;
                    state.disconnect_confirm_attempts = 0;
                    state.disconnect_builtin_confirmations = 0;
                    state.resample_attempts = 0;
                });
                ensure_delayed_route_resample_on_main();
            }
            RouteTransitionDecision::ApplyExternal(external) => {
                clear_route_transition_tracking_on_main();
                cancel_delayed_route_resample_on_main();
                handle_known_external_change_on_main(external);
            }
            RouteTransitionDecision::RetryUnknown => {
                // Every new route-change event re-arms a full bounded window;
                // a previous exhausted KeepKnown must not permanently block
                // future Unknown samples.
                with_state(|state| {
                    state.resample_attempts = 0;
                });
                ensure_delayed_route_resample_on_main();
            }
            RouteTransitionDecision::ConfirmDisconnect => {
                clear_route_transition_tracking_on_main();
                cancel_delayed_route_resample_on_main();
                handle_known_external_change_on_main(ExternalAudioRoute::None);
            }
            RouteTransitionDecision::KeepKnown => {
                clear_route_transition_tracking_on_main();
                cancel_delayed_route_resample_on_main();
            }
        }
    }

    fn delayed_route_resample_on_main(timer_generation: u64) {
        if ROUTE_RESAMPLE_GEN.load(Ordering::SeqCst) != timer_generation {
            return;
        }
        with_state(|state| state.resample_scheduled = false);
        if MainThreadMarker::new().is_none() {
            return;
        }
        let applying = with_state(|state| state.applying);
        if applying {
            with_state(|state| state.pending_route_resample = true);
            return;
        }
        let active = with_state(|state| state.active);
        if !active {
            return;
        }
        let sampled = current_route_sample_on_main();
        let (
            pending_disconnect,
            known_external,
            consecutive_builtin,
            unknown_attempts,
            normal_attempts,
        ) = with_state(|state| {
            if state.pending_disconnect_confirm {
                (
                    true,
                    state.external,
                    state.disconnect_builtin_confirmations,
                    state.disconnect_confirm_attempts,
                    0,
                )
            } else {
                state.resample_attempts = state.resample_attempts.saturating_add(1);
                (false, state.external, 0, 0, state.resample_attempts)
            }
        });
        let outcome = apply_route_transition(
            known_external,
            None,
            sampled,
            pending_disconnect,
            consecutive_builtin,
            unknown_attempts,
            ROUTE_RESAMPLE_MAX_ATTEMPTS,
        );
        match outcome.decision {
            RouteTransitionDecision::ConfirmDisconnect => {
                with_state(|state| {
                    state.pending_disconnect_confirm = false;
                    state.disconnect_confirm_attempts = 0;
                    state.disconnect_builtin_confirmations = 0;
                    state.resample_attempts = 0;
                });
                handle_known_external_change_on_main(ExternalAudioRoute::None);
            }
            RouteTransitionDecision::ApplyExternal(external) => {
                with_state(|state| {
                    state.pending_disconnect_confirm = false;
                    state.disconnect_confirm_attempts = 0;
                    state.disconnect_builtin_confirmations = 0;
                    state.resample_attempts = 0;
                });
                handle_known_external_change_on_main(external);
            }
            RouteTransitionDecision::StartDisconnectConfirmation => {
                // A delayed normal sample saw built-in against a known
                // external; start a fresh confirmation window while keeping the
                // known external.
                with_state(|state| {
                    state.pending_disconnect_confirm = true;
                    state.disconnect_confirm_attempts = 0;
                    state.disconnect_builtin_confirmations = 0;
                    state.resample_attempts = 0;
                });
                ensure_delayed_route_resample_on_main();
            }
            RouteTransitionDecision::RetryUnknown => {
                if pending_disconnect {
                    // Persist the separated counters: built-in confirmations
                    // reset on Unknown while the Unknown retry window advances.
                    with_state(|state| {
                        state.pending_disconnect_confirm = true;
                        state.disconnect_builtin_confirmations =
                            outcome.consecutive_builtin;
                        state.disconnect_confirm_attempts = outcome.unknown_attempts;
                        state.resample_attempts = 0;
                    });
                    ensure_delayed_route_resample_on_main();
                } else if normal_attempts < ROUTE_RESAMPLE_MAX_ATTEMPTS {
                    ensure_delayed_route_resample_on_main();
                } else {
                    with_state(|state| {
                        state.resample_attempts = 0;
                    });
                }
            }
            RouteTransitionDecision::KeepKnown => {
                with_state(|state| {
                    state.pending_disconnect_confirm = false;
                    state.disconnect_confirm_attempts = 0;
                    state.disconnect_builtin_confirmations = 0;
                    state.resample_attempts = 0;
                });
            }
        }
    }

    fn handle_known_external_change_on_main(external: ExternalAudioRoute) {
        let previous = with_state(|state| state.external);
        if route_sample_change(previous, RouteSample::Known(external)).is_none() {
            maybe_emit_audibility(sample_audibility_on_main());
            return;
        }
        let form_factor = current_device_form_factor_on_main();
        let handset = matches!(form_factor, FormFactor::Handset);
        let (active, manual) = with_state(|state| {
            state.external = external;
            (state.active, state.manual_route)
        });
        if external != ExternalAudioRoute::None {
            stop_proximity_on_main();
        }
        emit(VoiceRouteEvent::ExternalRoute { external });
        let effective = route_after_external_change(external, form_factor);
        if active && external != ExternalAudioRoute::None {
            let requested = manual.unwrap_or(if handset {
                VoiceRouteChoice::Earpiece
            } else {
                VoiceRouteChoice::Speaker
            });
            let Some(category) = with_state(|state| state.session_category) else {
                fail_closed_after_commit_on_main(
                    requested,
                    VoiceRouteFailureReason::Session,
                );
                return;
            };
            if let Some(output) = active_external_connect_override(category, external) {
                let session = unsafe { AVAudioSession::sharedInstance() };
                if override_output_port_on_main(&session, output).is_err() {
                    fail_closed_after_commit_on_main(
                        requested,
                        VoiceRouteFailureReason::Route,
                    );
                    return;
                }
            }
        }
        let mut pending_after_apply = false;
        if active && external == ExternalAudioRoute::None {
            let choice = match effective {
                VoiceRoute::Earpiece => Some(VoiceRouteChoice::Earpiece),
                VoiceRoute::Speaker => Some(VoiceRouteChoice::Speaker),
                VoiceRoute::External => None,
            };
            if let Some(choice) = choice {
                invalidate_route_rechecks_on_main();
                let current_category = with_state(|state| {
                    begin_route_apply_state(state);
                    state.session_category
                });
                let plan = session_apply_plan(choice, true, external, current_category);
                match apply_active_session_choice_on_main(plan, external) {
                    Ok(applied) => {
                        pending_after_apply = with_state(|state| {
                            state.applying = false;
                            state.apply_attempt = 0;
                            state.session_category = Some(applied.category);
                            consume_pending_route_evidence(state)
                        });
                    }
                    Err(reason) => {
                        with_state(cancel_route_apply_state);
                        emit(VoiceRouteEvent::RouteFailed {
                            requested: choice,
                            reason,
                        });
                        release_on_main(true);
                        return;
                    }
                }
            }
        }
        emit(VoiceRouteEvent::RouteApplied {
            route: effective,
            external,
        });
        maybe_emit_audibility(sample_audibility_on_main());
        if pending_after_apply {
            schedule_immediate_route_recheck_on_main();
        }
    }

    fn stop_proximity_on_main() {
        PROXIMITY_GEN.fetch_add(1, Ordering::SeqCst);
        with_state(clear_proximity_state);
        if MainThreadMarker::new().is_none() {
            return;
        }
        let device = current_device_raw();
        if !device.is_null() {
            let _: () = unsafe { msg_send![device, setProximityMonitoringEnabled: false] };
        }
    }

    fn set_proximity_on_main(
        app: &AppHandle,
        active: bool,
        entry_generation: u64,
        cancelled: &AtomicBool,
    ) {
        if !active {
            stop_proximity_on_main();
            return;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            stop_proximity_on_main();
            return;
        };
        let application_active =
            UIApplication::sharedApplication(mtm).applicationState() == UIApplicationState::Active;
        let allowed = || {
            proximity_enable_allowed(
                entry_generation,
                capture_route_generation(),
                cancelled.load(Ordering::SeqCst),
                application_active,
            )
        };
        if !allowed() {
            stop_proximity_on_main();
            return;
        }
        let form_factor = current_device_form_factor_on_main();
        if !matches!(form_factor, FormFactor::Handset) {
            stop_proximity_on_main();
            return;
        }
        let sampled_external = matches!(
            current_route_sample_on_main(),
            RouteSample::Known(external) if external != ExternalAudioRoute::None
        );
        if with_state(|state| state.external != ExternalAudioRoute::None) || sampled_external {
            stop_proximity_on_main();
            return;
        }
        let device = current_device_raw();
        if device.is_null() {
            stop_proximity_on_main();
            return;
        }
        with_state(|state| {
            if !state.proximity_active {
                state.last_proximity = None;
            }
            state.proximity_active = true;
        });
        let _: () = unsafe { msg_send![device, setProximityMonitoringEnabled: true] };
        if !allowed() {
            stop_proximity_on_main();
            return;
        }
        schedule_proximity_emit(app);
    }

    pub(super) fn set_proximity(app: &AppHandle, active: bool, entry_generation: u64) {
        let app_for_main = app.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let action_cancelled = Arc::clone(&cancelled);
        let result = on_main_result(app, move || {
            set_proximity_on_main(
                &app_for_main,
                active,
                entry_generation,
                &action_cancelled,
            )
        });
        if result.is_none() {
            cancelled.store(true, Ordering::SeqCst);
        }
    }

    fn schedule_proximity_emit(app: &AppHandle) {
        let generation = PROXIMITY_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let app = app.clone();
        let _ = std::thread::Builder::new()
            .name("keel-proximity".to_string())
            .spawn(move || {
                std::thread::sleep(Duration::from_millis(PROXIMITY_DEBOUNCE_MS));
                if PROXIMITY_GEN.load(Ordering::SeqCst) != generation {
                    return;
                }
                let _ = app.run_on_main_thread(move || {
                    if PROXIMITY_GEN.load(Ordering::SeqCst) != generation {
                        return;
                    }
                    emit_proximity_if_changed_on_main();
                });
            });
    }

    fn emit_proximity_if_changed_on_main() {
        let active = with_state(|state| state.proximity_active);
        if !active || MainThreadMarker::new().is_none() {
            return;
        }
        let device = current_device_raw();
        if device.is_null() {
            return;
        }
        let near: bool = unsafe { msg_send![device, proximityState] };
        let pending = with_state(|state| {
            if !state.proximity_active || state.last_proximity == Some(near) {
                None
            } else {
                state.last_proximity = Some(near);
                Some(near)
            }
        });
        if let Some(near) = pending {
            emit(VoiceRouteEvent::Proximity { near });
        }
    }

    fn release_on_main(emit_suspended: bool) {
        cancel_delayed_route_resample_on_main();
        invalidate_route_rechecks_on_main();
        let was_active = with_state(|state| {
            let was_active = state.active;
            rollback_route_state(state);
            was_active
        });
        stop_proximity_on_main();
        deactivate_session_on_main();
        if emit_suspended && should_emit_suspended(was_active) {
            emit(VoiceRouteEvent::Suspended);
        }
    }

    pub(super) fn release(app: &AppHandle, emit_suspended: bool) {
        let _ = on_main_result(app, move || release_on_main(emit_suspended));
    }

    pub(super) fn suspend(app: &AppHandle) {
        bump_route_generation();
        let app = app.clone();
        on_main_async(&app, move || release_on_main(true));
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    use super::*;

    pub(super) fn install(_app: &AppHandle) {}

    pub(super) fn capabilities(_app: &AppHandle) -> VoiceRouteCapabilities {
        unsupported_capabilities()
    }

    pub(super) fn set_route(
        _app: &AppHandle,
        requested: VoiceRouteChoice,
        _entry_generation: u64,
    ) -> bool {
        emit(VoiceRouteEvent::RouteFailed {
            requested,
            reason: VoiceRouteFailureReason::Unavailable,
        });
        false
    }

    pub(super) fn set_proximity(
        _app: &AppHandle,
        _active: bool,
        _entry_generation: u64,
    ) {
    }

    pub(super) fn release(_app: &AppHandle, _emit_suspended: bool) {}

    pub(super) fn suspend(_app: &AppHandle) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde::ser::{self, Serialize};

    #[derive(Debug)]
    struct TestError(String);

    impl std::fmt::Display for TestError {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str(&self.0)
        }
    }

    impl std::error::Error for TestError {}

    impl ser::Error for TestError {
        fn custom<T: std::fmt::Display>(message: T) -> Self {
            Self(message.to_string())
        }
    }

    struct TestSerializer;

    struct TestStruct {
        fields: Vec<(&'static str, String)>,
    }

    impl ser::SerializeStruct for TestStruct {
        type Ok = String;
        type Error = TestError;

        fn serialize_field<T: ?Sized + Serialize>(
            &mut self,
            key: &'static str,
            value: &T,
        ) -> Result<(), Self::Error> {
            let rendered = value.serialize(TestSerializer)?;
            self.fields.push((key, rendered));
            Ok(())
        }

        fn end(self) -> Result<String, Self::Error> {
            let body = self
                .fields
                .into_iter()
                .map(|(key, value)| format!("\"{key}\":{value}"))
                .collect::<Vec<_>>()
                .join(",");
            Ok(format!("{{{body}}}"))
        }
    }

    impl ser::Serializer for TestSerializer {
        type Ok = String;
        type Error = TestError;
        type SerializeSeq = ser::Impossible<String, TestError>;
        type SerializeTuple = ser::Impossible<String, TestError>;
        type SerializeTupleStruct = ser::Impossible<String, TestError>;
        type SerializeTupleVariant = ser::Impossible<String, TestError>;
        type SerializeMap = ser::Impossible<String, TestError>;
        type SerializeStruct = TestStruct;
        type SerializeStructVariant = ser::Impossible<String, TestError>;

        fn serialize_bool(self, value: bool) -> Result<String, TestError> {
            Ok(value.to_string())
        }

        fn serialize_i8(self, _value: i8) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_i16(self, _value: i16) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_i32(self, _value: i32) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_i64(self, _value: i64) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_u8(self, _value: u8) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_u16(self, _value: u16) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_u32(self, _value: u32) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_u64(self, _value: u64) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_f32(self, _value: f32) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_f64(self, _value: f64) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_char(self, _value: char) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_str(self, value: &str) -> Result<String, TestError> {
            let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
            Ok(format!("\"{escaped}\""))
        }

        fn serialize_bytes(self, _value: &[u8]) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_none(self) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_some<T: ?Sized + Serialize>(self, value: &T) -> Result<String, TestError> {
            value.serialize(self)
        }

        fn serialize_unit(self) -> Result<String, TestError> {
            Ok("null".to_string())
        }

        fn serialize_unit_struct(self, _name: &'static str) -> Result<String, TestError> {
            Ok("null".to_string())
        }

        fn serialize_unit_variant(
            self,
            _name: &'static str,
            _variant_index: u32,
            variant: &'static str,
        ) -> Result<String, TestError> {
            Ok(format!("\"{variant}\""))
        }

        fn serialize_newtype_struct<T: ?Sized + Serialize>(
            self,
            _name: &'static str,
            value: &T,
        ) -> Result<String, TestError> {
            value.serialize(self)
        }

        fn serialize_newtype_variant<T: ?Sized + Serialize>(
            self,
            _name: &'static str,
            _variant_index: u32,
            _variant: &'static str,
            _value: &T,
        ) -> Result<String, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_seq(self, _len: Option<usize>) -> Result<Self::SerializeSeq, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_tuple(self, _len: usize) -> Result<Self::SerializeTuple, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_tuple_struct(
            self,
            _name: &'static str,
            _len: usize,
        ) -> Result<Self::SerializeTupleStruct, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_tuple_variant(
            self,
            _name: &'static str,
            _variant_index: u32,
            _variant: &'static str,
            _len: usize,
        ) -> Result<Self::SerializeTupleVariant, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_map(self, _len: Option<usize>) -> Result<Self::SerializeMap, TestError> {
            Err(TestError("unsupported".to_string()))
        }

        fn serialize_struct(
            self,
            _name: &'static str,
            _len: usize,
        ) -> Result<Self::SerializeStruct, TestError> {
            Ok(TestStruct { fields: Vec::new() })
        }

        fn serialize_struct_variant(
            self,
            _name: &'static str,
            _variant_index: u32,
            _variant: &'static str,
            _len: usize,
        ) -> Result<Self::SerializeStructVariant, TestError> {
            Err(TestError("unsupported".to_string()))
        }
    }

    fn json<T: Serialize + ?Sized>(value: &T) -> String {
        value
            .serialize(TestSerializer)
            .expect("test serializer supports voice route types")
    }

    #[test]
    fn external_port_types_map_to_contract_kinds() {
        assert_eq!(
            classify_external_port_types(&["Headphones"]),
            ExternalAudioRoute::Wired
        );
        assert_eq!(
            classify_external_port_types(&["HeadsetMic"]),
            ExternalAudioRoute::Wired
        );
        assert_eq!(
            classify_external_port_types(&["LineOut"]),
            ExternalAudioRoute::Wired
        );
        assert_eq!(
            classify_external_port_types(&["USBAudio"]),
            ExternalAudioRoute::Wired
        );
        assert_eq!(
            classify_external_port_types(&["HDMI", "DisplayPort"]),
            ExternalAudioRoute::Wired
        );
        for port in ["PCI", "FireWire", "AVB", "Thunderbolt"] {
            assert_eq!(
                classify_external_port_types(&[port]),
                ExternalAudioRoute::Wired,
                "port={port}"
            );
        }
        assert_eq!(
            classify_external_port_types(&["BluetoothA2DP"]),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            classify_external_port_types(&["BluetoothA2DPOutput"]),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            classify_external_port_types(&["BluetoothHFP"]),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            classify_external_port_types(&["BluetoothLE"]),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            classify_external_port_types(&["HeadphonesBT"]),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            classify_external_port_types(&["HeadsetBT"]),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            classify_external_port_types(&["CarAudio"]),
            ExternalAudioRoute::Car
        );
        assert_eq!(
            classify_external_port_types(&[]),
            ExternalAudioRoute::None
        );
        assert_eq!(
            classify_external_port_types(&["BuiltInSpeaker", "BuiltInReceiver"]),
            ExternalAudioRoute::None
        );
        assert_eq!(
            classify_external_port_types(&[
                "Speaker",
                "Receiver",
                "AirPlay",
                "Virtual",
                "Unknown"
            ]),
            ExternalAudioRoute::None
        );
        assert_eq!(
            classify_external_port_types(&["CarAudio", "BluetoothA2DP", "Headphones"]),
            ExternalAudioRoute::Wired
        );
    }

    #[test]
    fn route_sample_classification_distinguishes_unknown_from_builtin_disconnect() {
        for port in [
            "BluetoothA2DP",
            "BluetoothA2DPOutput",
            "BluetoothHFP",
            "BluetoothLE",
            "HeadphonesBT",
            "HeadsetBT",
        ] {
            assert_eq!(
                classify_route_sample(&[port]),
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                "port={port}"
            );
        }
        // An external port wins regardless of unknown/extra entries.
        assert_eq!(
            classify_route_sample(&["HeadphonesBT", "Unknown"]),
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            classify_route_sample(&["BuiltInReceiver", "HeadphonesBT", "Unknown"]),
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            classify_route_sample(&["BuiltInReceiver", "USBAudio"]),
            RouteSample::Known(ExternalAudioRoute::Wired)
        );
        assert_eq!(
            classify_route_sample(&["CarAudio"]),
            RouteSample::Known(ExternalAudioRoute::Car)
        );
        // Only a non-empty all-built-in output list is a confirmed disconnect.
        for builtin in [
            &["BuiltInReceiver"][..],
            &["BuiltInSpeaker"][..],
            &["Speaker"][..],
            &["Receiver"][..],
            &["BuiltInSpeaker", "BuiltInReceiver"][..],
        ] {
            assert_eq!(
                classify_route_sample(builtin),
                RouteSample::Known(ExternalAudioRoute::None),
                "ports={builtin:?}"
            );
        }
        // Empty, unrecognized, mixed or AirPlay outputs are inconclusive.
        for unknown in [
            &[][..],
            &["Unknown"][..],
            &["AirPlay"][..],
            &["BuiltInReceiver", "Unknown"][..],
            &["BuiltInReceiver", "AirPlay"][..],
            &[""][..],
        ] {
            assert_eq!(
                classify_route_sample(unknown),
                RouteSample::Unknown,
                "ports={unknown:?}"
            );
        }
    }

    #[test]
    fn route_sample_merge_and_unknown_never_clear_known_external() {
        // A single built-in sample against a known external is not an
        // immediate disconnect: the known external is preserved until the
        // transition confirmation window confirms the change.
        assert_eq!(
            merge_route_sample(
                RouteSample::Known(ExternalAudioRoute::None),
                ExternalAudioRoute::Bluetooth,
                Some(ExternalAudioRoute::Bluetooth)
            ),
            ExternalAudioRoute::Bluetooth
        );
        // A probed external also wins a transient built-in sample while state
        // has none yet.
        assert_eq!(
            merge_route_sample(
                RouteSample::Known(ExternalAudioRoute::None),
                ExternalAudioRoute::None,
                Some(ExternalAudioRoute::Bluetooth)
            ),
            ExternalAudioRoute::Bluetooth
        );
        // A confirmed built-in with no prior external remains built-in.
        assert_eq!(
            merge_route_sample(
                RouteSample::Known(ExternalAudioRoute::None),
                ExternalAudioRoute::None,
                Some(ExternalAudioRoute::None)
            ),
            ExternalAudioRoute::None
        );
        // Unknown keeps the state's known external.
        assert_eq!(
            merge_route_sample(
                RouteSample::Unknown,
                ExternalAudioRoute::Bluetooth,
                None
            ),
            ExternalAudioRoute::Bluetooth
        );
        // Unknown also keeps known external when the probe saw built-in.
        assert_eq!(
            merge_route_sample(
                RouteSample::Unknown,
                ExternalAudioRoute::Bluetooth,
                Some(ExternalAudioRoute::None)
            ),
            ExternalAudioRoute::Bluetooth
        );
        // Unknown falls back to a probed known external when state has none.
        assert_eq!(
            merge_route_sample(
                RouteSample::Unknown,
                ExternalAudioRoute::None,
                Some(ExternalAudioRoute::Bluetooth)
            ),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            merge_route_sample(
                RouteSample::Unknown,
                ExternalAudioRoute::None,
                Some(ExternalAudioRoute::None)
            ),
            ExternalAudioRoute::None
        );
        // A confirmed external sample always updates immediately.
        assert_eq!(
            merge_route_sample(
                RouteSample::Known(ExternalAudioRoute::Wired),
                ExternalAudioRoute::Bluetooth,
                Some(ExternalAudioRoute::Bluetooth)
            ),
            ExternalAudioRoute::Wired
        );
        // Unknown never produces a confirmed route transition/disconnect.
        assert_eq!(
            route_sample_change(ExternalAudioRoute::Bluetooth, RouteSample::Unknown),
            None
        );
        assert_eq!(
            route_sample_change(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::Bluetooth)
            ),
            None
        );
        assert_eq!(
            route_sample_change(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::None)
            ),
            Some(ExternalAudioRoute::None)
        );
        assert_eq!(
            route_sample_change(
                ExternalAudioRoute::None,
                RouteSample::Known(ExternalAudioRoute::Bluetooth)
            ),
            Some(ExternalAudioRoute::Bluetooth)
        );
    }

    #[test]
    fn active_reapply_keeps_known_external_and_emits_only_route_applied() {
        // The frozen UI's externalRoute reapply calls set_route again while
        // active. Both an empty/Unknown sample and a transient built-in sample
        // must keep Bluetooth and the second commit must not emit another
        // externalRoute.
        for sampled in [
            RouteSample::Unknown,
            RouteSample::Known(ExternalAudioRoute::None),
        ] {
            let known = merge_route_sample(sampled, ExternalAudioRoute::Bluetooth, None);
            assert_eq!(known, ExternalAudioRoute::Bluetooth, "sampled={sampled:?}");
        }
        let known = ExternalAudioRoute::Bluetooth;
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                known,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                known,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        let applied = AppliedRoute {
            route: route_applied_for_request(VoiceRouteChoice::Earpiece, known),
            external: known,
            audible: true,
        };
        assert_eq!(
            route_applied_events(ExternalAudioRoute::Bluetooth, applied),
            vec![VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Bluetooth,
            }]
        );
        let speaker = AppliedRoute {
            route: route_applied_for_request(VoiceRouteChoice::Speaker, known),
            external: known,
            audible: true,
        };
        assert_eq!(
            route_applied_events(ExternalAudioRoute::Bluetooth, speaker),
            vec![VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Bluetooth,
            }]
        );
    }

    #[test]
    fn handset_start_keeps_initial_playback_probe_and_defers_speaker_override() {
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            assert_eq!(
                session_apply_plan(
                    requested,
                    false,
                    ExternalAudioRoute::None,
                    None
                ),
                SessionApplyPlan::ProbePlayback,
                "requested={requested:?}"
            );
            assert_eq!(
                session_apply_plan(
                    requested,
                    false,
                    ExternalAudioRoute::Bluetooth,
                    Some(SessionCategory::PlayAndRecord)
                ),
                SessionApplyPlan::ProbePlayback,
                "requested={requested:?}"
            );
        }
        // The probe always reports Known(external) on the handset window; the
        // 40ms built-in transient after category switching must not erase it.
        assert_eq!(
            merge_route_sample(
                RouteSample::Known(ExternalAudioRoute::None),
                ExternalAudioRoute::None,
                Some(ExternalAudioRoute::Bluetooth)
            ),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            merge_route_sample(
                RouteSample::Unknown,
                ExternalAudioRoute::None,
                Some(ExternalAudioRoute::Bluetooth)
            ),
            ExternalAudioRoute::Bluetooth
        );
        assert_eq!(
            category_after_probe(
                VoiceRouteChoice::Speaker,
                ExternalAudioRoute::Bluetooth,
                true
            ),
            SessionCategory::PlayAndRecord
        );
        assert_eq!(
            category_after_probe(
                VoiceRouteChoice::Earpiece,
                ExternalAudioRoute::None,
                true
            ),
            SessionCategory::PlayAndRecord
        );
        // Initial PlayAndRecord apply always starts with override None; a
        // Speaker override only happens after the bounded confirmation window.
        for external in [
            ExternalAudioRoute::None,
            ExternalAudioRoute::Bluetooth,
            ExternalAudioRoute::Wired,
        ] {
            assert_eq!(
                output_override_after_probe(
                    VoiceRouteChoice::Speaker,
                    SessionCategory::PlayAndRecord,
                    external
                ),
                SessionOutputOverride::None,
                "external={external:?}"
            );
        }
        assert_eq!(
            desired_output_override(
                VoiceRouteChoice::Speaker,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::Speaker
        );
        assert_eq!(
            desired_output_override(
                VoiceRouteChoice::Speaker,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::Bluetooth
            ),
            SessionOutputOverride::None
        );
    }

    #[test]
    fn initial_probe_settle_retries_unknown_until_known_or_bounds() {
        // Initial Known samples settle immediately without any retry sleep.
        assert_eq!(
            initial_probe_settle_decision(
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                0,
                3
            ),
            ProbeSettleDecision::Settle(RouteSample::Known(ExternalAudioRoute::Bluetooth))
        );
        assert_eq!(
            initial_probe_settle_decision(
                RouteSample::Known(ExternalAudioRoute::None),
                0,
                3
            ),
            ProbeSettleDecision::Settle(RouteSample::Known(ExternalAudioRoute::None))
        );
        // Unknown retries up to the bounded window; exhaustion returns Unknown
        // (mapped to probed_external=None) and continues instead of failing.
        assert_eq!(
            probed_external_from_sample(RouteSample::Known(ExternalAudioRoute::Bluetooth)),
            Some(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            probed_external_from_sample(RouteSample::Known(ExternalAudioRoute::None)),
            Some(ExternalAudioRoute::None)
        );
        assert_eq!(
            probed_external_from_sample(RouteSample::Unknown),
            None
        );
        for retries in 0..3 {
            assert_eq!(
                initial_probe_settle_decision(RouteSample::Unknown, retries, 3),
                ProbeSettleDecision::Retry,
                "retries={retries}"
            );
        }
        assert_eq!(
            initial_probe_settle_decision(RouteSample::Unknown, 3, 3),
            ProbeSettleDecision::Settle(RouteSample::Unknown)
        );
        // A third retry that becomes Known(external) or Known(None) returns the
        // corresponding sample after exactly three sleeps.
        for expected in [
            RouteSample::Known(ExternalAudioRoute::Bluetooth),
            RouteSample::Known(ExternalAudioRoute::None),
        ] {
            let mut retries = 0u8;
            let mut sleeps = 0u8;
            let mut samples = [
                RouteSample::Unknown,
                RouteSample::Unknown,
                RouteSample::Unknown,
                expected,
            ]
            .into_iter();
            let settled = loop {
                let sampled = samples.next().expect("sample sequence");
                match initial_probe_settle_decision(sampled, retries, 3) {
                    ProbeSettleDecision::Settle(sample) => break sample,
                    ProbeSettleDecision::Retry => {
                        sleeps += 1;
                        retries += 1;
                    }
                }
            };
            assert_eq!(settled, expected);
            assert_eq!(sleeps, 3);
            assert_eq!(probed_external_from_sample(settled), Some(match expected {
                RouteSample::Known(external) => external,
                RouteSample::Unknown => panic!("expected Known"),
            }));
        }
        // Three retries that all stay Unknown return None semantics (Unknown)
        // after exactly three sleeps.
        let mut retries = 0u8;
        let mut sleeps = 0u8;
        let mut samples = [RouteSample::Unknown; 4].into_iter();
        let settled = loop {
            let sampled = samples.next().expect("sample sequence");
            match initial_probe_settle_decision(sampled, retries, 3) {
                ProbeSettleDecision::Settle(sample) => break sample,
                ProbeSettleDecision::Retry => {
                    sleeps += 1;
                    retries += 1;
                }
            }
        };
        assert_eq!(settled, RouteSample::Unknown);
        assert_eq!(sleeps, 3);
        assert_eq!(probed_external_from_sample(settled), None);
    }

    #[test]
    fn bluetooth_a2dp_output_probe_settle_and_commit_events() {
        let sampled = classify_route_sample(&["BluetoothA2DPOutput"]);
        assert_eq!(
            sampled,
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        );
        let settled = match initial_probe_settle_decision(sampled, 0, 3) {
            ProbeSettleDecision::Settle(sample) => sample,
            ProbeSettleDecision::Retry => panic!("Known sample must settle immediately"),
        };
        assert_eq!(settled, RouteSample::Known(ExternalAudioRoute::Bluetooth));
        let probed_external = probed_external_from_sample(settled);
        assert_eq!(probed_external, Some(ExternalAudioRoute::Bluetooth));
        let committed = apply_route_transition(
            ExternalAudioRoute::None,
            probed_external,
            settled,
            false,
            0,
            0,
            3,
        );
        assert_eq!(committed.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(
            committed.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert!(!committed.pending_disconnect);
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            let applied = AppliedRoute {
                route: route_applied_for_request(requested, committed.external),
                external: committed.external,
                audible: true,
            };
            let events = route_applied_events(ExternalAudioRoute::None, applied);
            assert_eq!(
                events,
                vec![
                    VoiceRouteEvent::ExternalRoute {
                        external: ExternalAudioRoute::Bluetooth,
                    },
                    VoiceRouteEvent::RouteApplied {
                        route: VoiceRoute::External,
                        external: ExternalAudioRoute::Bluetooth,
                    },
                ]
            );
            assert_eq!(
                json(&events[0]),
                r#"{"type":"externalRoute","external":"bluetooth"}"#
            );
            assert_eq!(
                json(&events[1]),
                r#"{"type":"routeApplied","route":"external","external":"bluetooth"}"#
            );
        }
    }

    #[test]
    fn otis_unknown_probe_recovers_bluetooth_evidence_without_fail_closed() {
        // Probe settles as Unknown after the bounded retries, and the initial
        // post-apply sample is Unknown again (empty outputs).
        let probed_external = match initial_probe_settle_decision(RouteSample::Unknown, 3, 3) {
            ProbeSettleDecision::Settle(RouteSample::Known(external)) => Some(external),
            ProbeSettleDecision::Settle(RouteSample::Unknown) => None,
            ProbeSettleDecision::Retry => panic!("bounded settle must terminate"),
        };
        assert_eq!(probed_external, None);
        let post = apply_route_transition(
            ExternalAudioRoute::None,
            probed_external,
            RouteSample::Unknown,
            false,
            0,
            0,
            3,
        );
        assert_eq!(post.external, ExternalAudioRoute::None);
        assert_eq!(post.decision, RouteTransitionDecision::RetryUnknown);
        assert!(!post.pending_disconnect);

        // The route-change notification still carries the previous Bluetooth
        // route; it recovers the external kind despite empty outputs.
        let effective = route_change_evidence(
            RouteSample::Unknown,
            Some(ExternalAudioRoute::Bluetooth),
            false,
            false,
        );
        assert_eq!(effective, RouteSample::Known(ExternalAudioRoute::Bluetooth));
        let recovered = apply_route_transition(
            ExternalAudioRoute::None,
            probed_external,
            effective,
            false,
            0,
            0,
            3,
        );
        assert_eq!(recovered.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(
            recovered.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert!(!recovered.pending_disconnect);

        // Earpiece Unknown x3 -> UseBuiltIn; Speaker Unknown x3 -> UseSpeaker;
        // neither fail-closes or releases the session.
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 1, 3),
            EarpieceConfirmDecision::Retry
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 2, 3),
            EarpieceConfirmDecision::Retry
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 3, 3),
            EarpieceConfirmDecision::UseBuiltIn
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 1, 3),
            SpeakerConfirmDecision::Retry
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 2, 3),
            SpeakerConfirmDecision::Retry
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 3, 3),
            SpeakerConfirmDecision::UseSpeaker
        );
        // A successful commit with recovered Bluetooth emits externalRoute
        // first, then routeApplied external/bluetooth, never RouteFailed or
        // Suspended.
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            let applied = AppliedRoute {
                route: route_applied_for_request(requested, recovered.external),
                external: recovered.external,
                audible: true,
            };
            let events = route_applied_events(ExternalAudioRoute::None, applied);
            assert_eq!(
                events,
                vec![
                    VoiceRouteEvent::ExternalRoute {
                        external: ExternalAudioRoute::Bluetooth,
                    },
                    VoiceRouteEvent::RouteApplied {
                        route: VoiceRoute::External,
                        external: ExternalAudioRoute::Bluetooth,
                    },
                ]
            );
            assert!(events.iter().all(|event| !matches!(
                event,
                VoiceRouteEvent::RouteFailed { .. } | VoiceRouteEvent::Suspended
            )));
        }
    }

    #[test]
    fn route_change_evidence_table_prioritizes_old_and_pending_disconnect() {
        assert_eq!(
            route_change_evidence(
                RouteSample::Unknown,
                Some(ExternalAudioRoute::Bluetooth),
                false,
                false
            ),
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        );
        for previous in [None, Some(ExternalAudioRoute::None)] {
            assert_eq!(
                route_change_evidence(RouteSample::Unknown, previous, false, false),
                RouteSample::Unknown
            );
        }
        assert_eq!(
            route_change_evidence(
                RouteSample::Known(ExternalAudioRoute::None),
                Some(ExternalAudioRoute::Bluetooth),
                false,
                false
            ),
            RouteSample::Known(ExternalAudioRoute::None)
        );
        assert_eq!(
            route_change_evidence(
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                Some(ExternalAudioRoute::None),
                false,
                false
            ),
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            route_change_evidence(
                RouteSample::Unknown,
                Some(ExternalAudioRoute::Bluetooth),
                true,
                false
            ),
            RouteSample::Unknown
        );
        assert_eq!(
            route_change_evidence(
                RouteSample::Unknown,
                Some(ExternalAudioRoute::Bluetooth),
                false,
                true
            ),
            RouteSample::Unknown
        );
        assert_eq!(
            route_change_evidence(
                RouteSample::Known(ExternalAudioRoute::None),
                Some(ExternalAudioRoute::Bluetooth),
                true,
                true
            ),
            RouteSample::Known(ExternalAudioRoute::None)
        );

        assert_eq!(
            merge_pending_route_evidence(
                Some(ExternalAudioRoute::Wired),
                Some(ExternalAudioRoute::Bluetooth)
            ),
            Some(ExternalAudioRoute::Wired)
        );
        assert_eq!(
            merge_pending_route_evidence(
                Some(ExternalAudioRoute::None),
                Some(ExternalAudioRoute::Bluetooth)
            ),
            Some(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            merge_pending_route_evidence(None, Some(ExternalAudioRoute::Bluetooth)),
            Some(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            merge_pending_route_evidence(
                Some(ExternalAudioRoute::Bluetooth),
                Some(ExternalAudioRoute::Wired)
            ),
            Some(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            merge_pending_route_evidence(
                Some(ExternalAudioRoute::None),
                Some(ExternalAudioRoute::None)
            ),
            None
        );
        assert_eq!(merge_pending_route_evidence(None, None), None);
    }

    #[test]
    fn record_applying_route_change_merges_and_old_device_has_priority() {
        let mut state = RouteState::new();
        record_applying_route_change(
            &mut state,
            false,
            Some(ExternalAudioRoute::Bluetooth),
        );
        assert!(state.pending_route_resample);
        assert_eq!(
            state.pending_previous_external,
            Some(ExternalAudioRoute::Bluetooth)
        );
        assert!(!state.pending_old_device_unavailable);
        record_applying_route_change(&mut state, false, Some(ExternalAudioRoute::Wired));
        assert_eq!(
            state.pending_previous_external,
            Some(ExternalAudioRoute::Wired)
        );
        // Some(None)/None never erase captured external evidence.
        record_applying_route_change(&mut state, false, Some(ExternalAudioRoute::None));
        assert_eq!(
            state.pending_previous_external,
            Some(ExternalAudioRoute::Wired)
        );
        record_applying_route_change(&mut state, false, None);
        assert_eq!(
            state.pending_previous_external,
            Some(ExternalAudioRoute::Wired)
        );

        // Old-device priority clears previous evidence even when external is
        // None, and only sets pending old-device when external is known.
        let mut state = RouteState::new();
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        record_applying_route_change(&mut state, true, Some(ExternalAudioRoute::Wired));
        assert_eq!(state.pending_previous_external, None);
        assert!(!state.pending_old_device_unavailable);
        assert!(state.pending_route_resample);

        let mut state = RouteState::new();
        state.external = ExternalAudioRoute::Bluetooth;
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        record_applying_route_change(&mut state, true, Some(ExternalAudioRoute::Wired));
        assert_eq!(state.pending_previous_external, None);
        assert!(state.pending_old_device_unavailable);

        // A pending old-device flag is effective old-device even when the new
        // notification itself is not.
        let mut state = RouteState::new();
        state.external = ExternalAudioRoute::Bluetooth;
        state.pending_old_device_unavailable = true;
        state.pending_previous_external = Some(ExternalAudioRoute::Wired);
        record_applying_route_change(&mut state, false, Some(ExternalAudioRoute::Wired));
        assert_eq!(state.pending_previous_external, None);
        assert!(state.pending_old_device_unavailable);

        // Pending old-device with external None is cleared rather than kept.
        let mut state = RouteState::new();
        state.pending_old_device_unavailable = true;
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        record_applying_route_change(&mut state, false, Some(ExternalAudioRoute::Bluetooth));
        assert_eq!(state.pending_previous_external, None);
        assert!(!state.pending_old_device_unavailable);

        // Active reapply never captures previous-route evidence.
        let mut state = RouteState::new();
        state.active = true;
        record_applying_route_change(
            &mut state,
            false,
            Some(ExternalAudioRoute::Bluetooth),
        );
        assert_eq!(state.pending_previous_external, None);
        assert!(state.pending_route_resample);
    }

    #[test]
    fn applying_previous_route_is_consumed_by_commit_or_fail_recheck() {
        let mut state = RouteState::new();
        begin_route_apply_state(&mut state);
        record_applying_route_change(
            &mut state,
            false,
            Some(ExternalAudioRoute::Bluetooth),
        );
        // Commit/fail without release keeps captured evidence only while a
        // recheck is pending.
        state.active = true;
        state.applying = false;
        let pending = consume_pending_route_evidence(&mut state);
        assert!(pending);
        assert_eq!(
            state.pending_previous_external,
            Some(ExternalAudioRoute::Bluetooth)
        );
        let taken = state.pending_previous_external.take();
        let merged = merge_pending_route_evidence(None, taken);
        assert_eq!(merged, Some(ExternalAudioRoute::Bluetooth));
        assert_eq!(state.pending_previous_external, None);
        let effective = route_change_evidence(RouteSample::Unknown, merged, false, false);
        assert_eq!(
            effective,
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        );
        let outcome = apply_route_transition(
            ExternalAudioRoute::None,
            None,
            effective,
            false,
            0,
            0,
            3,
        );
        assert_eq!(outcome.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(
            outcome.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );

        // A commit/fail without a pending recheck drops stale evidence.
        let mut state = RouteState::new();
        state.active = true;
        state.applying = true;
        state.pending_old_device_unavailable = true;
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        let pending = consume_pending_route_evidence(&mut state);
        assert!(!pending);
        assert!(!state.pending_old_device_unavailable);
        assert_eq!(state.pending_previous_external, None);
        let merged =
            merge_pending_route_evidence(None, state.pending_previous_external.take());
        assert_eq!(merged, None);
        let effective = route_change_evidence(RouteSample::Unknown, merged, false, false);
        assert_eq!(effective, RouteSample::Unknown);
        let outcome = apply_route_transition(
            ExternalAudioRoute::None,
            None,
            effective,
            false,
            0,
            0,
            3,
        );
        assert_eq!(outcome.external, ExternalAudioRoute::None);
        assert_eq!(outcome.decision, RouteTransitionDecision::RetryUnknown);
    }

    #[test]
    fn pending_disconnect_branch_uses_original_sample_not_previous_route() {
        let merged = merge_pending_route_evidence(
            Some(ExternalAudioRoute::Bluetooth),
            Some(ExternalAudioRoute::Wired),
        );
        assert_eq!(merged, Some(ExternalAudioRoute::Bluetooth));
        let sampled_builtin = RouteSample::Known(ExternalAudioRoute::None);
        let effective =
            route_change_evidence(sampled_builtin, merged, false, true);
        assert_eq!(effective, sampled_builtin);
        let outcome = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            effective,
            true,
            0,
            0,
            3,
        );
        assert_eq!(outcome.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(outcome.decision, RouteTransitionDecision::RetryUnknown);
        assert!(outcome.pending_disconnect);
        assert_eq!(outcome.consecutive_builtin, 1);

        let effective = route_change_evidence(
            RouteSample::Unknown,
            Some(ExternalAudioRoute::Bluetooth),
            false,
            true,
        );
        assert_eq!(effective, RouteSample::Unknown);
        let outcome = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            effective,
            true,
            0,
            0,
            3,
        );
        assert_eq!(outcome.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(outcome.decision, RouteTransitionDecision::RetryUnknown);
        assert!(outcome.pending_disconnect);
        assert_eq!(outcome.unknown_attempts, 1);
    }

    #[test]
    fn cancel_route_apply_clears_evidence_and_stale_recheck_token_is_rejected() {
        use std::sync::atomic::{AtomicU64, Ordering};

        let mut state = RouteState::new();
        state.active = true;
        state.applying = true;
        state.pending_route_resample = true;
        state.pending_old_device_unavailable = true;
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        cancel_route_apply_state(&mut state);
        assert!(!state.applying);
        assert!(!state.pending_route_resample);
        assert!(!state.pending_old_device_unavailable);
        assert_eq!(state.pending_previous_external, None);
        assert!(!consume_pending_route_evidence(&mut state));
        assert_eq!(
            route_change_evidence(
                RouteSample::Unknown,
                merge_pending_route_evidence(
                    None,
                    state.pending_previous_external.take()
                ),
                false,
                false
            ),
            RouteSample::Unknown
        );

        // A new attempt/reapply bump makes the old recheck token stale.
        let generation = AtomicU64::new(7);
        let old_token = generation.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(route_recheck_token_live(
            old_token,
            generation.load(Ordering::SeqCst)
        ));
        let new_token = generation.fetch_add(1, Ordering::SeqCst) + 1;
        assert_ne!(old_token, new_token);
        assert!(!route_recheck_token_live(
            old_token,
            generation.load(Ordering::SeqCst)
        ));
        assert!(route_recheck_token_live(
            new_token,
            generation.load(Ordering::SeqCst)
        ));
    }

    #[test]
    fn active_reapply_after_confirmed_disconnect_does_not_revive_bluetooth() {
        let mut state = RouteState::new();
        state.active = true;
        state.external = ExternalAudioRoute::None;
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        begin_route_apply_state(&mut state);
        assert!(state.applying);
        assert!(!state.pending_route_resample);
        assert!(!state.pending_old_device_unavailable);
        assert_eq!(state.pending_previous_external, None);
        record_applying_route_change(
            &mut state,
            false,
            Some(ExternalAudioRoute::Bluetooth),
        );
        assert!(state.pending_route_resample);
        assert_eq!(state.pending_previous_external, None);
        state.applying = false;
        let pending = consume_pending_route_evidence(&mut state);
        assert!(pending);
        assert_eq!(state.pending_previous_external, None);
        let merged = merge_pending_route_evidence(
            None,
            state.pending_previous_external.take(),
        );
        let effective = route_change_evidence(RouteSample::Unknown, merged, false, false);
        assert_eq!(effective, RouteSample::Unknown);
        let outcome = apply_route_transition(
            state.external,
            None,
            effective,
            false,
            0,
            0,
            3,
        );
        assert_eq!(outcome.external, ExternalAudioRoute::None);
        assert_eq!(outcome.decision, RouteTransitionDecision::RetryUnknown);
        assert!(!outcome.pending_disconnect);
    }

    #[test]
    fn initial_confirmation_continues_after_unknown_even_without_probe_builtin() {
        // Even when the probe did not confirm a built-in route
        // (probed_external=None), unknown confirmation samples must not
        // fail-close the initial playback attempt.
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            assert_eq!(
                session_apply_plan(requested, false, ExternalAudioRoute::None, None),
                SessionApplyPlan::ProbePlayback
            );
        }
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 3, 3),
            EarpieceConfirmDecision::UseBuiltIn
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 3, 3),
            SpeakerConfirmDecision::UseSpeaker
        );
    }

    #[test]
    fn bluetooth_probed_external_survives_empty_play_and_record_samples_without_disconnect() {
        let probed_external = Some(ExternalAudioRoute::Bluetooth);
        let established = apply_route_transition(
            ExternalAudioRoute::None,
            probed_external,
            RouteSample::Known(ExternalAudioRoute::Bluetooth),
            false,
            0,
            0,
            3,
        );
        assert_eq!(established.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(
            established.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        let mut state = established;
        for _ in 0..5 {
            state = apply_route_transition(
                state.external,
                probed_external,
                RouteSample::Unknown,
                state.pending_disconnect,
                state.consecutive_builtin,
                state.unknown_attempts,
                3,
            );
            assert_eq!(state.external, ExternalAudioRoute::Bluetooth);
            assert_eq!(state.decision, RouteTransitionDecision::RetryUnknown);
            assert!(!state.pending_disconnect);
        }
        let applied = AppliedRoute {
            route: route_applied_for_request(VoiceRouteChoice::Earpiece, state.external),
            external: state.external,
            audible: true,
        };
        assert_eq!(
            route_applied_events(ExternalAudioRoute::Bluetooth, applied),
            vec![VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Bluetooth,
            }]
        );
    }

    #[test]
    fn bluetooth_probed_external_single_builtin_then_unknown_needs_two_confirmations() {
        let probed_external = Some(ExternalAudioRoute::Bluetooth);
        // A single P&R built-in receiver transient starts confirmation but
        // keeps the probed Bluetooth route.
        let start = apply_route_transition(
            ExternalAudioRoute::None,
            probed_external,
            RouteSample::Known(ExternalAudioRoute::None),
            false,
            0,
            0,
            3,
        );
        assert_eq!(
            start.decision,
            RouteTransitionDecision::StartDisconnectConfirmation
        );
        assert_eq!(start.external, ExternalAudioRoute::Bluetooth);
        assert!(start.pending_disconnect);
        assert_eq!(start.consecutive_builtin, 0);
        let mut state = start;
        // Multiple Unknown samples keep Bluetooth, pending, and reset the
        // consecutive built-in count.
        for _ in 0..2 {
            state = apply_route_transition(
                state.external,
                probed_external,
                RouteSample::Unknown,
                state.pending_disconnect,
                state.consecutive_builtin,
                state.unknown_attempts,
                3,
            );
            assert_eq!(state.decision, RouteTransitionDecision::RetryUnknown);
            assert_eq!(state.external, ExternalAudioRoute::Bluetooth);
            assert!(state.pending_disconnect);
            assert_eq!(state.consecutive_builtin, 0);
        }
        // First delayed Known(None) does not disconnect yet.
        let first = apply_route_transition(
            state.external,
            probed_external,
            RouteSample::Known(ExternalAudioRoute::None),
            state.pending_disconnect,
            state.consecutive_builtin,
            state.unknown_attempts,
            3,
        );
        assert_eq!(first.decision, RouteTransitionDecision::RetryUnknown);
        assert_eq!(first.external, ExternalAudioRoute::Bluetooth);
        assert!(first.pending_disconnect);
        assert_eq!(first.consecutive_builtin, 1);
        // Second consecutive Known(None) (>=100ms later) confirms disconnect.
        let second = apply_route_transition(
            first.external,
            probed_external,
            RouteSample::Known(ExternalAudioRoute::None),
            first.pending_disconnect,
            first.consecutive_builtin,
            first.unknown_attempts,
            3,
        );
        assert_eq!(
            second.decision,
            RouteTransitionDecision::ConfirmDisconnect
        );
        assert_eq!(second.external, ExternalAudioRoute::None);
        assert!(!second.pending_disconnect);
    }

    #[test]
    fn speaker_confirmation_is_bounded_and_disconnect_requires_stable_confirmation() {
        // Initial Speaker confirmation: external wins immediately, a built-in
        // sample needs the full bounded window, and Unknown times out by
        // continuing with Speaker instead of releasing the session.
        assert_eq!(
            initial_speaker_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                1,
                3
            ),
            SpeakerConfirmDecision::UseExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            initial_speaker_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::None),
                1,
                3
            ),
            SpeakerConfirmDecision::Retry
        );
        assert_eq!(
            initial_speaker_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::None),
                3,
                3
            ),
            SpeakerConfirmDecision::UseSpeaker
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 1, 3),
            SpeakerConfirmDecision::Retry
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 3, 3),
            SpeakerConfirmDecision::UseSpeaker
        );
        assert_eq!(
            initial_speaker_confirmation_decision(RouteSample::Unknown, 2, 3),
            SpeakerConfirmDecision::Retry
        );
        assert_eq!(
            initial_speaker_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::Wired),
                2,
                3
            ),
            SpeakerConfirmDecision::UseExternal(ExternalAudioRoute::Wired)
        );

        // Disconnect confirmation: a single built-in sample against a known
        // external must go through the delayed confirmation window.
        assert!(should_start_disconnect_confirmation(
            ExternalAudioRoute::Bluetooth,
            RouteSample::Known(ExternalAudioRoute::None)
        ));
        assert!(!should_start_disconnect_confirmation(
            ExternalAudioRoute::None,
            RouteSample::Known(ExternalAudioRoute::None)
        ));
        assert!(!should_start_disconnect_confirmation(
            ExternalAudioRoute::Bluetooth,
            RouteSample::Unknown
        ));
        assert!(!should_start_disconnect_confirmation(
            ExternalAudioRoute::Bluetooth,
            RouteSample::Known(ExternalAudioRoute::Bluetooth)
        ));
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::None),
                0,
                0,
                3
            ),
            DisconnectConfirmationDecision::Retry
        );
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::None),
                1,
                0,
                3
            ),
            DisconnectConfirmationDecision::ConfirmDisconnect
        );
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                0,
                0,
                3
            ),
            DisconnectConfirmationDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::Wired),
                0,
                0,
                3
            ),
            DisconnectConfirmationDecision::ApplyExternal(ExternalAudioRoute::Wired)
        );
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::None,
                RouteSample::Known(ExternalAudioRoute::None),
                0,
                0,
                3
            ),
            DisconnectConfirmationDecision::ApplyExternal(ExternalAudioRoute::None)
        );
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Unknown,
                0,
                0,
                3
            ),
            DisconnectConfirmationDecision::Retry
        );
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Unknown,
                0,
                2,
                3
            ),
            DisconnectConfirmationDecision::KeepKnown
        );

        // Real-device sequence 29.07 -> 29.19 -> 29.27: probe knows Bluetooth,
        // then Keel reports empty outputs afterwards. The known external must
        // survive the whole sequence with no disconnect event.
        let mut known = merge_route_sample(
            RouteSample::Known(ExternalAudioRoute::Bluetooth),
            ExternalAudioRoute::None,
            None,
        );
        assert_eq!(known, ExternalAudioRoute::Bluetooth);
        known = merge_route_sample(RouteSample::Unknown, known, None);
        assert_eq!(known, ExternalAudioRoute::Bluetooth);
        known = merge_route_sample(RouteSample::Unknown, known, None);
        assert_eq!(known, ExternalAudioRoute::Bluetooth);
        // The post-category transient built-in keeps known Bluetooth and
        // starts confirmation; a subsequent Bluetooth sample cancels it.
        assert!(should_start_disconnect_confirmation(
            known,
            RouteSample::Known(ExternalAudioRoute::None)
        ));
        assert_eq!(
            disconnect_confirmation_decision(
                known,
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                0,
                0,
                3
            ),
            DisconnectConfirmationDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            route_applied_events(
                ExternalAudioRoute::Bluetooth,
                AppliedRoute {
                    route: VoiceRoute::External,
                    external: ExternalAudioRoute::Bluetooth,
                    audible: true,
                }
            ),
            vec![VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Bluetooth,
            }]
        );
        // Stable built-in confirmation eventually clears the external and emits
        // externalRoute none before the fallback routeApplied.
        assert_eq!(
            disconnect_confirmation_decision(
                ExternalAudioRoute::Bluetooth,
                RouteSample::Known(ExternalAudioRoute::None),
                1,
                0,
                3
            ),
            DisconnectConfirmationDecision::ConfirmDisconnect
        );
        assert_eq!(
            route_applied_events(
                ExternalAudioRoute::Bluetooth,
                AppliedRoute {
                    route: VoiceRoute::Earpiece,
                    external: ExternalAudioRoute::None,
                    audible: true,
                }
            ),
            vec![
                VoiceRouteEvent::ExternalRoute {
                    external: ExternalAudioRoute::None,
                },
                VoiceRouteEvent::RouteApplied {
                    route: VoiceRoute::Earpiece,
                    external: ExternalAudioRoute::None,
                },
            ]
        );
    }

    #[test]
    fn transition_state_machine_distinguishes_transient_builtin_from_confirmed_disconnect() {
        // Known(External) -> Known(None) transient must not clear external or
        // emit disconnect; it only starts pending confirmation.
        let start = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            Some(ExternalAudioRoute::Bluetooth),
            RouteSample::Known(ExternalAudioRoute::Bluetooth),
            false,
            0,
            0,
            3,
        );
        assert_eq!(
            start.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(start.external, ExternalAudioRoute::Bluetooth);
        assert!(!start.pending_disconnect);

        let transient = apply_route_transition(
            start.external,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            start.pending_disconnect,
            0,
            0,
            3,
        );
        assert_eq!(
            transient.decision,
            RouteTransitionDecision::StartDisconnectConfirmation
        );
        assert_eq!(transient.external, ExternalAudioRoute::Bluetooth);
        assert!(transient.pending_disconnect);
        assert_eq!(transient.consecutive_builtin, 0);

        // Pending confirmation retries on Unknown, resets the consecutive
        // built-in count, and keeps the known external.
        let retry = apply_route_transition(
            transient.external,
            None,
            RouteSample::Unknown,
            transient.pending_disconnect,
            transient.consecutive_builtin,
            transient.unknown_attempts,
            3,
        );
        assert_eq!(retry.decision, RouteTransitionDecision::RetryUnknown);
        assert_eq!(retry.external, ExternalAudioRoute::Bluetooth);
        assert!(retry.pending_disconnect);
        assert_eq!(retry.consecutive_builtin, 0);
        assert_eq!(retry.unknown_attempts, 1);

        // Returning Bluetooth cancels pending and emits no disconnect.
        let restored = apply_route_transition(
            retry.external,
            None,
            RouteSample::Known(ExternalAudioRoute::Bluetooth),
            retry.pending_disconnect,
            retry.consecutive_builtin,
            retry.unknown_attempts,
            3,
        );
        assert_eq!(
            restored.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(restored.external, ExternalAudioRoute::Bluetooth);
        assert!(!restored.pending_disconnect);

        // Unknown exhaustion keeps known external and ends pending.
        let exhausted = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Unknown,
            true,
            0,
            2,
            3,
        );
        assert_eq!(exhausted.decision, RouteTransitionDecision::KeepKnown);
        assert_eq!(exhausted.external, ExternalAudioRoute::Bluetooth);
        assert!(!exhausted.pending_disconnect);

        // Stable Known(None) during pending confirmation needs two consecutive
        // delayed samples: the first keeps pending and stays on the known
        // external, the second confirms disconnect.
        let first_confirm = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            true,
            0,
            0,
            3,
        );
        assert_eq!(
            first_confirm.decision,
            RouteTransitionDecision::RetryUnknown
        );
        assert_eq!(first_confirm.external, ExternalAudioRoute::Bluetooth);
        assert!(first_confirm.pending_disconnect);
        assert_eq!(first_confirm.consecutive_builtin, 1);
        assert_eq!(first_confirm.unknown_attempts, 0);
        let confirmed = apply_route_transition(
            first_confirm.external,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            first_confirm.pending_disconnect,
            first_confirm.consecutive_builtin,
            first_confirm.unknown_attempts,
            3,
        );
        assert_eq!(
            confirmed.decision,
            RouteTransitionDecision::ConfirmDisconnect
        );
        assert_eq!(confirmed.external, ExternalAudioRoute::None);
        assert!(!confirmed.pending_disconnect);

        // Unknown followed by a single Known(None) must not confirm; Unknown
        // interrupts the consecutive built-in count.
        let unknown_first = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Unknown,
            true,
            0,
            0,
            3,
        );
        assert_eq!(unknown_first.decision, RouteTransitionDecision::RetryUnknown);
        assert!(unknown_first.pending_disconnect);
        assert_eq!(unknown_first.consecutive_builtin, 0);
        assert_eq!(unknown_first.unknown_attempts, 1);
        let single_builtin = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            unknown_first.pending_disconnect,
            unknown_first.consecutive_builtin,
            unknown_first.unknown_attempts,
            3,
        );
        assert_eq!(
            single_builtin.decision,
            RouteTransitionDecision::RetryUnknown
        );
        assert_eq!(single_builtin.external, ExternalAudioRoute::Bluetooth);
        assert!(single_builtin.pending_disconnect);
        assert_eq!(single_builtin.consecutive_builtin, 1);
        let second_builtin = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            single_builtin.pending_disconnect,
            single_builtin.consecutive_builtin,
            single_builtin.unknown_attempts,
            3,
        );
        assert_eq!(
            second_builtin.decision,
            RouteTransitionDecision::ConfirmDisconnect
        );
        assert_eq!(second_builtin.external, ExternalAudioRoute::None);

        // Known(None) -> Unknown -> Known(None) also does not confirm on the
        // single trailing built-in sample.
        let known_unknown = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Unknown,
            first_confirm.pending_disconnect,
            first_confirm.consecutive_builtin,
            first_confirm.unknown_attempts,
            3,
        );
        assert_eq!(
            known_unknown.decision,
            RouteTransitionDecision::RetryUnknown
        );
        assert_eq!(known_unknown.external, ExternalAudioRoute::Bluetooth);
        assert!(known_unknown.pending_disconnect);
        assert_eq!(known_unknown.consecutive_builtin, 0);
        let trailing_builtin = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            known_unknown.pending_disconnect,
            known_unknown.consecutive_builtin,
            known_unknown.unknown_attempts,
            3,
        );
        assert_eq!(
            trailing_builtin.decision,
            RouteTransitionDecision::RetryUnknown
        );
        assert_eq!(trailing_builtin.external, ExternalAudioRoute::Bluetooth);
        assert!(trailing_builtin.pending_disconnect);
        assert_eq!(trailing_builtin.consecutive_builtin, 1);

        // Unknown, Unknown, Known(None) still needs a second built-in tick.
        let unknown_two = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Unknown,
            unknown_first.pending_disconnect,
            unknown_first.consecutive_builtin,
            unknown_first.unknown_attempts,
            3,
        );
        assert_eq!(unknown_two.decision, RouteTransitionDecision::RetryUnknown);
        assert_eq!(unknown_two.unknown_attempts, 2);
        let after_two_unknown = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            unknown_two.pending_disconnect,
            unknown_two.consecutive_builtin,
            unknown_two.unknown_attempts,
            3,
        );
        assert_eq!(
            after_two_unknown.decision,
            RouteTransitionDecision::RetryUnknown
        );
        assert_eq!(after_two_unknown.external, ExternalAudioRoute::Bluetooth);
        assert!(after_two_unknown.pending_disconnect);
        assert_eq!(after_two_unknown.consecutive_builtin, 1);

        // A delayed timer scheduled by needs_delayed that lands on the 40ms
        // Receiver transient must start confirmation rather than disconnect
        // immediately; two consecutive delayed Known(None) samples then confirm.
        let delayed_transient = apply_route_transition(
            ExternalAudioRoute::Bluetooth,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            false,
            0,
            0,
            3,
        );
        assert_eq!(
            delayed_transient.decision,
            RouteTransitionDecision::StartDisconnectConfirmation
        );
        assert_eq!(delayed_transient.external, ExternalAudioRoute::Bluetooth);
        assert!(delayed_transient.pending_disconnect);
        let delayed_first = apply_route_transition(
            delayed_transient.external,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            delayed_transient.pending_disconnect,
            delayed_transient.consecutive_builtin,
            delayed_transient.unknown_attempts,
            3,
        );
        assert_eq!(delayed_first.decision, RouteTransitionDecision::RetryUnknown);
        assert_eq!(delayed_first.external, ExternalAudioRoute::Bluetooth);
        assert!(delayed_first.pending_disconnect);
        assert_eq!(delayed_first.consecutive_builtin, 1);
        let delayed_confirmed = apply_route_transition(
            delayed_first.external,
            None,
            RouteSample::Known(ExternalAudioRoute::None),
            delayed_first.pending_disconnect,
            delayed_first.consecutive_builtin,
            delayed_first.unknown_attempts,
            3,
        );
        assert_eq!(
            delayed_confirmed.decision,
            RouteTransitionDecision::ConfirmDisconnect
        );
        assert_eq!(delayed_confirmed.external, ExternalAudioRoute::None);
        // A Known(external) between the two delayed samples cancels pending.
        let delayed_cancelled = apply_route_transition(
            delayed_first.external,
            None,
            RouteSample::Known(ExternalAudioRoute::Bluetooth),
            delayed_first.pending_disconnect,
            delayed_first.consecutive_builtin,
            delayed_first.unknown_attempts,
            3,
        );
        assert_eq!(
            delayed_cancelled.decision,
            RouteTransitionDecision::ApplyExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(delayed_cancelled.external, ExternalAudioRoute::Bluetooth);
        assert!(!delayed_cancelled.pending_disconnect);

        // Probed external is also preserved against a single built-in sample.
        let probed = apply_route_transition(
            ExternalAudioRoute::None,
            Some(ExternalAudioRoute::Bluetooth),
            RouteSample::Known(ExternalAudioRoute::None),
            false,
            0,
            0,
            3,
        );
        assert_eq!(
            probed.decision,
            RouteTransitionDecision::StartDisconnectConfirmation
        );
        assert_eq!(probed.external, ExternalAudioRoute::Bluetooth);
        assert!(probed.pending_disconnect);
        let probed_unknown = apply_route_transition(
            ExternalAudioRoute::None,
            Some(ExternalAudioRoute::Bluetooth),
            RouteSample::Unknown,
            false,
            0,
            0,
            3,
        );
        assert_eq!(probed_unknown.external, ExternalAudioRoute::Bluetooth);
    }

    #[test]
    fn earpiece_initial_confirmation_continues_on_unknown_and_old_device_reason_is_direct() {
        assert_eq!(
            initial_earpiece_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::None),
                1,
                3
            ),
            EarpieceConfirmDecision::UseBuiltIn
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::Bluetooth),
                1,
                3
            ),
            EarpieceConfirmDecision::UseExternal(ExternalAudioRoute::Bluetooth)
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 1, 3),
            EarpieceConfirmDecision::Retry
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 2, 3),
            EarpieceConfirmDecision::Retry
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(RouteSample::Unknown, 3, 3),
            EarpieceConfirmDecision::UseBuiltIn
        );
        assert_eq!(
            initial_earpiece_confirmation_decision(
                RouteSample::Known(ExternalAudioRoute::None),
                3,
                3
            ),
            EarpieceConfirmDecision::UseBuiltIn
        );
        assert!(is_old_device_unavailable_route_reason(2));
        assert!(!is_old_device_unavailable_route_reason(0));
        assert!(!is_old_device_unavailable_route_reason(1));
        assert!(!is_old_device_unavailable_route_reason(3));
    }

    #[test]
    fn form_factor_and_capabilities_follow_device_idiom() {
        assert_eq!(form_factor_from_idiom(0), FormFactor::Handset);
        assert_eq!(form_factor_from_idiom(1), FormFactor::Tablet);
        assert_eq!(form_factor_from_idiom(5), FormFactor::DesktopWeb);
        assert_eq!(form_factor_from_idiom(-1), FormFactor::DesktopWeb);

        let handset = supported_capabilities(
            FormFactor::Handset,
            ExternalAudioRoute::Bluetooth,
            false,
        );
        assert_eq!(
            handset,
            VoiceRouteCapabilities {
                supported: true,
                form_factor: FormFactor::Handset,
                has_earpiece: true,
                has_proximity: true,
                external: ExternalAudioRoute::Bluetooth,
                audible: false,
            }
        );
        let tablet =
            supported_capabilities(FormFactor::Tablet, ExternalAudioRoute::None, true);
        assert!(!tablet.has_earpiece);
        assert!(!tablet.has_proximity);
        assert_eq!(tablet.form_factor, FormFactor::Tablet);

        let unsupported = unsupported_capabilities();
        assert!(!unsupported.supported);
        assert_eq!(unsupported.form_factor, FormFactor::Tablet);
        assert!(!unsupported.has_earpiece);
        assert!(!unsupported.has_proximity);
        assert_eq!(unsupported.external, ExternalAudioRoute::None);
        assert!(unsupported.audible);
    }

    #[test]
    fn audibility_is_best_effort_and_never_false_mutes() {
        assert!(!audible_from_output_volume(0.0));
        assert!(!audible_from_output_volume(0.01));
        assert!(audible_from_output_volume(0.02));
        assert!(audible_from_output_volume(1.0));
        assert!(audible_from_output_volume(f32::NAN));
        assert!(audible_from_output_volume(f32::INFINITY));
        assert!(audible_from_output_volume(f32::NEG_INFINITY));
        assert!(!audible_from_output_volume(-0.5));
    }

    #[test]
    fn effective_route_honours_external_and_disconnect_fallback() {
        assert_eq!(
            route_applied_for_request(
                VoiceRouteChoice::Earpiece,
                ExternalAudioRoute::None
            ),
            VoiceRoute::Earpiece
        );
        assert_eq!(
            route_applied_for_request(
                VoiceRouteChoice::Speaker,
                ExternalAudioRoute::None
            ),
            VoiceRoute::Speaker
        );
        for external in [
            ExternalAudioRoute::Wired,
            ExternalAudioRoute::Bluetooth,
            ExternalAudioRoute::Car,
        ] {
            assert_eq!(
                route_applied_for_request(VoiceRouteChoice::Speaker, external),
                VoiceRoute::External
            );
            assert_eq!(
                route_after_external_change(external, FormFactor::Handset),
                VoiceRoute::External
            );
        }
        assert_eq!(
            route_after_external_change(ExternalAudioRoute::None, FormFactor::Handset),
            VoiceRoute::Earpiece
        );
        assert_eq!(
            route_after_external_change(ExternalAudioRoute::None, FormFactor::Tablet),
            VoiceRoute::Speaker
        );
        assert_eq!(
            route_after_external_change(ExternalAudioRoute::None, FormFactor::DesktopWeb),
            VoiceRoute::Speaker
        );
    }

    #[test]
    fn route_choice_accepts_only_local_choices() {
        assert_eq!(
            parse_route_choice("earpiece"),
            Some(VoiceRouteChoice::Earpiece)
        );
        assert_eq!(
            parse_route_choice("speaker"),
            Some(VoiceRouteChoice::Speaker)
        );
        assert_eq!(parse_route_choice("external"), None);
        assert_eq!(parse_route_choice(""), None);
        assert_eq!(parse_route_choice("SPEAKER"), None);

        assert!(!should_emit_suspended(false));
        assert!(should_emit_suspended(true));
    }

    #[test]
    fn capabilities_json_matches_contract_fields() {
        assert_eq!(
            json(&VoiceRouteCapabilities {
                supported: true,
                form_factor: FormFactor::Handset,
                has_earpiece: true,
                has_proximity: true,
                external: ExternalAudioRoute::Wired,
                audible: false,
            }),
            r#"{"supported":true,"formFactor":"handset","hasEarpiece":true,"hasProximity":true,"external":"wired","audible":false}"#
        );
        assert_eq!(
            json(&unsupported_capabilities()),
            r#"{"supported":false,"formFactor":"tablet","hasEarpiece":false,"hasProximity":false,"external":"none","audible":true}"#
        );
        assert_eq!(
            json(&FormFactor::DesktopWeb),
            r#""desktop-web""#
        );
    }

    #[test]
    fn activation_completion_handles_success_failure_late_callbacks_and_ownership() {
        // Live, owned attempt: success continues, failure fails closed.
        assert_eq!(
            activation_completion_action(true, 5, 5, false, true),
            ActivationCompletionAction::Continue
        );
        assert_eq!(
            activation_completion_action(false, 5, 5, false, true),
            ActivationCompletionAction::FailLive
        );
        // Timeout/cancel of the owning attempt: late success must roll back,
        // never continue to override/sampling/commit.
        assert_eq!(
            activation_completion_action(true, 5, 5, true, true),
            ActivationCompletionAction::RollbackOwned
        );
        assert_eq!(
            activation_completion_action(true, 5, 5, false, true),
            ActivationCompletionAction::Continue
        );
        // Release/suspend bumps the generation: late completion is stale.
        assert_eq!(
            activation_completion_action(true, 5, 6, false, true),
            ActivationCompletionAction::RollbackOwned
        );
        // A stale callback for an attempt that no longer owns the apply state
        // (e.g. a newer attempt started) must not touch the newer state.
        assert_eq!(
            activation_completion_action(true, 5, 6, false, false),
            ActivationCompletionAction::IgnoreStale
        );
        assert_eq!(
            activation_completion_action(false, 5, 5, true, false),
            ActivationCompletionAction::IgnoreStale
        );
    }

    #[test]
    fn attempt_arbiter_commit_and_timeout_are_mutually_exclusive() {
        // Deterministic orders: timeout first prevents commit; commit first
        // prevents timeout.
        let arbiter = AttemptArbiter::new();
        assert!(arbiter.try_timeout());
        assert!(!arbiter.try_commit());
        assert!(!arbiter.is_committed());
        let arbiter = AttemptArbiter::new();
        assert!(arbiter.try_commit());
        assert!(!arbiter.try_timeout());
        assert!(arbiter.is_committed());

        // Concurrent boundary stress: exactly one side wins, so a committed
        // route can never be returned as failed with RouteFailed, and a
        // timed-out route can never commit.
        use std::sync::Barrier;
        for _ in 0..64 {
            let arbiter = std::sync::Arc::new(AttemptArbiter::new());
            let commit_arbiter = std::sync::Arc::clone(&arbiter);
            let timeout_arbiter = std::sync::Arc::clone(&arbiter);
            let barrier = std::sync::Arc::new(Barrier::new(2));
            let commit_barrier = std::sync::Arc::clone(&barrier);
            let timeout_barrier = std::sync::Arc::clone(&barrier);
            let commit = std::thread::spawn(move || {
                commit_barrier.wait();
                commit_arbiter.try_commit()
            });
            let timeout = std::thread::spawn(move || {
                timeout_barrier.wait();
                timeout_arbiter.try_timeout()
            });
            let commit_won = commit.join().expect("commit thread");
            let timeout_won = timeout.join().expect("timeout thread");
            assert!(commit_won ^ timeout_won);
            assert_eq!(arbiter.is_committed(), commit_won);
        }
    }

    #[test]
    fn serial_session_queue_orders_deactivate_before_later_activate() {
        let mut queue = SerialSessionQueue::new();
        // First activate starts immediately; a release deactivate queues
        // behind it and cannot be overtaken.
        let (first_id, first) = queue.enqueue("activate-1").expect("first starts");
        assert_eq!(first, "activate-1");
        assert_eq!(queue.enqueue("deactivate-1"), None);
        // A later apply activation queues behind the deactivate.
        assert_eq!(queue.enqueue("activate-2"), None);
        let next = queue.complete(first_id);
        assert_eq!(
            next,
            SerialSessionComplete::Advanced(Some((first_id + 1, "deactivate-1")))
        );
        assert_eq!(
            queue.complete(first_id + 1),
            SerialSessionComplete::Advanced(Some((first_id + 2, "activate-2")))
        );
        assert_eq!(
            queue.complete(first_id + 2),
            SerialSessionComplete::Advanced(None)
        );
        // Duplicate/stale completions do not disturb a fresh in-flight op.
        let (fresh_id, fresh) = queue.enqueue("deactivate-2").expect("fresh starts");
        assert_eq!(fresh, "deactivate-2");
        assert_eq!(
            queue.complete(fresh_id + 10),
            SerialSessionComplete::Stale
        );
        assert_eq!(queue.enqueue("activate-3"), None);
        assert_eq!(
            queue.complete(fresh_id),
            SerialSessionComplete::Advanced(Some((fresh_id + 1, "activate-3")))
        );
    }

    #[test]
    fn serial_session_queue_abandons_stuck_activation_without_wedging_deactivate() {
        let mut queue = SerialSessionQueue::new();
        let (stuck_id, _) = queue.enqueue("activate-stuck").expect("first starts");
        assert_eq!(queue.enqueue("deactivate"), None);
        assert_eq!(queue.enqueue("activate-next"), None);
        // Worker timeout evicts the never-completing activation and advances
        // straight to the queued deactivate, then the later apply activation.
        assert_eq!(
            queue.abandon(stuck_id),
            SerialSessionComplete::Advanced(Some((stuck_id + 1, "deactivate")))
        );
        // A late callback for the evicted id is stale and cannot disturb the
        // deactivate/new activation queue.
        assert_eq!(queue.complete(stuck_id), SerialSessionComplete::Stale);
        assert_eq!(
            queue.complete(stuck_id + 1),
            SerialSessionComplete::Advanced(Some((stuck_id + 2, "activate-next")))
        );
        assert_eq!(
            queue.complete(stuck_id + 2),
            SerialSessionComplete::Advanced(None)
        );
    }

    #[test]
    fn serial_session_queue_reentrant_enqueue_after_complete_keeps_fifo() {
        // finish_session_op calls queue.complete (advancing next to in-flight)
        // before invoking the completed op's completion callback. A re-entrant
        // enqueue inside that callback must land behind the advanced next op.
        let mut queue = SerialSessionQueue::new();
        let (first_id, _) = queue.enqueue("activate-first").expect("first starts");
        assert_eq!(queue.enqueue("deactivate-next"), None);
        let next = queue.complete(first_id);
        assert_eq!(
            next,
            SerialSessionComplete::Advanced(Some((first_id + 1, "deactivate-next")))
        );
        // Completion callback re-enters enqueue.
        assert_eq!(queue.enqueue("activate-reentrant"), None);
        assert_eq!(
            queue.complete(first_id + 1),
            SerialSessionComplete::Advanced(Some((
                first_id + 2,
                "activate-reentrant"
            )))
        );
        assert_eq!(
            queue.complete(first_id + 2),
            SerialSessionComplete::Advanced(None)
        );
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum TestSessionOp {
        Activate(Option<u64>),
        Deactivate,
    }

    impl SessionOpMeta for TestSessionOp {
        fn is_activation(&self) -> bool {
            matches!(self, TestSessionOp::Activate(_))
        }

        fn attempt_id(&self) -> Option<u64> {
            match self {
                TestSessionOp::Activate(attempt) => *attempt,
                TestSessionOp::Deactivate => None,
            }
        }
    }

    #[test]
    fn scheduler_watchdog_never_evicts_in_flight_deactivate() {
        let mut scheduler = SessionScheduler::new();
        let (activate_id, _) = scheduler
            .enqueue(TestSessionOp::Activate(Some(1)))
            .expect("activation starts");
        assert!(scheduler.enqueue(TestSessionOp::Deactivate).is_none());
        // Complete activation so the rollback/release deactivate is in flight.
        let next = scheduler.complete(activate_id, true);
        let deactivate_id = activate_id + 1;
        assert_eq!(
            next,
            SessionSchedulerEvent::Completed(Some((
                deactivate_id,
                TestSessionOp::Deactivate
            )))
        );
        assert!(scheduler
            .enqueue(TestSessionOp::Activate(Some(2)))
            .is_none());
        // Watchdog/abandon must refuse to evict a Deactivate barrier, so the
        // later apply activation cannot overtake it.
        assert_eq!(scheduler.watchdog_evict(deactivate_id), None);
        assert_eq!(scheduler.abandon_attempt(2), None);
        assert_eq!(
            scheduler.complete(deactivate_id, true),
            SessionSchedulerEvent::Completed(Some((
                deactivate_id + 1,
                TestSessionOp::Activate(Some(2))
            )))
        );
    }

    #[test]
    fn aborted_activation_late_success_converges_with_deactivate_unless_superseded() {
        // Scenario A: stuck activation is abandoned, rollback deactivate is
        // in flight; its late success returns after the deactivate was already
        // started, so the caller must enqueue a convergence deactivate behind
        // the current deactivate.
        let mut scheduler = SessionScheduler::new();
        let (stuck_id, _) = scheduler
            .enqueue(TestSessionOp::Activate(Some(7)))
            .expect("activation starts");
        assert!(scheduler.enqueue(TestSessionOp::Deactivate).is_none());
        let next = scheduler
            .abandon_attempt(7)
            .expect("attempt activation evicted");
        let deactivate_id = stuck_id + 1;
        assert_eq!(
            next,
            Some((deactivate_id, TestSessionOp::Deactivate))
        );
        let late = scheduler.complete(stuck_id, true);
        assert_eq!(
            late,
            SessionSchedulerEvent::LateAbandonedActivation {
                success: true,
                has_newer_activation: false,
                attempt_id: Some(7),
            }
        );
        assert!(late_activation_requires_deactivate(
            true,
            false,
            false,
            None,
            Some(7)
        ));
        // Late convergence enqueue lands behind the in-flight deactivate.
        assert!(scheduler.enqueue(TestSessionOp::Deactivate).is_none());
        assert_eq!(
            scheduler.complete(deactivate_id, true),
            SessionSchedulerEvent::Completed(Some((
                deactivate_id + 1,
                TestSessionOp::Deactivate
            )))
        );

        // Scenario B: a newer apply activation is pending; late success must
        // not append a deactivate that would overtake/kill the new activation.
        let mut scheduler = SessionScheduler::new();
        let (stuck_id, _) = scheduler
            .enqueue(TestSessionOp::Activate(Some(8)))
            .expect("activation starts");
        assert!(scheduler.enqueue(TestSessionOp::Deactivate).is_none());
        assert!(scheduler
            .enqueue(TestSessionOp::Activate(Some(9)))
            .is_none());
        assert_eq!(
            scheduler.abandon_attempt(8),
            Some(Some((stuck_id + 1, TestSessionOp::Deactivate)))
        );
        let late = scheduler.complete(stuck_id, true);
        assert_eq!(
            late,
            SessionSchedulerEvent::LateAbandonedActivation {
                success: true,
                has_newer_activation: true,
                attempt_id: Some(8),
            }
        );
        assert!(!late_activation_requires_deactivate(
            true,
            true,
            false,
            None,
            Some(8)
        ));

        // Scenario C: late failure needs no convergence; a committed active
        // route or a newer applying attempt also owns the session and must
        // not be deactivated by the stale callback.
        assert!(!late_activation_requires_deactivate(
            false,
            false,
            false,
            None,
            Some(8)
        ));
        assert!(!late_activation_requires_deactivate(
            true,
            false,
            true,
            None,
            Some(8)
        ));
        assert!(!late_activation_requires_deactivate(
            true,
            false,
            false,
            Some(9),
            Some(8)
        ));
        // Same (still rolled-back-in-progress) attempt does converge.
        assert!(late_activation_requires_deactivate(
            true,
            false,
            false,
            Some(8),
            Some(8)
        ));
    }

    #[test]
    fn failure_and_timeout_claim_emit_at_most_one_route_failed() {
        // Deterministic orders: failure first blocks timeout and commit;
        // timeout first blocks failure and commit.
        let arbiter = AttemptArbiter::new();
        assert!(arbiter.try_failure());
        assert!(!arbiter.try_timeout());
        assert!(!arbiter.try_commit());
        assert!(arbiter.is_failed());
        assert!(!arbiter.is_timed_out());
        assert!(!arbiter.is_committed());

        let arbiter = AttemptArbiter::new();
        assert!(arbiter.try_timeout());
        assert!(!arbiter.try_failure());
        assert!(!arbiter.try_commit());
        assert!(arbiter.is_timed_out());
        assert!(!arbiter.is_failed());

        let arbiter = AttemptArbiter::new();
        assert!(arbiter.try_commit());
        assert!(!arbiter.try_failure());
        assert!(!arbiter.try_timeout());
        assert!(arbiter.is_committed());

        // Concurrent commit/failure/timeout contention: exactly one terminal
        // claim wins, so a single attempt can never emit RouteFailed twice.
        use std::sync::Barrier;
        for _ in 0..64 {
            let arbiter = std::sync::Arc::new(AttemptArbiter::new());
            let barrier = std::sync::Arc::new(Barrier::new(3));
            let mut handles = Vec::new();
            for contender in 0..3 {
                let arbiter = std::sync::Arc::clone(&arbiter);
                let barrier = std::sync::Arc::clone(&barrier);
                handles.push(std::thread::spawn(move || {
                    barrier.wait();
                    match contender {
                        0 => arbiter.try_commit(),
                        1 => arbiter.try_failure(),
                        _ => arbiter.try_timeout(),
                    }
                }));
            }
            let wins: usize = handles
                .into_iter()
                .map(|handle| usize::from(handle.join().expect("contender")))
                .sum();
            assert_eq!(wins, 1);
            let states = [
                arbiter.is_committed(),
                arbiter.is_failed(),
                arbiter.is_timed_out(),
            ];
            assert_eq!(states.into_iter().filter(|won| *won).count(), 1);
        }
    }

    #[test]
    fn late_route_attempt_is_rejected_and_rolls_back_state() {
        use std::sync::atomic::{AtomicU64, Ordering};

        let generation = AtomicU64::new(3);
        let entry = generation.load(Ordering::SeqCst);
        assert_eq!(
            route_commit_gate(entry, entry, false),
            RouteCommitGate::Commit
        );
        // release/suspend bumps the generation while set_route is in flight.
        generation.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            route_commit_gate(entry, generation.load(Ordering::SeqCst), false),
            RouteCommitGate::RollbackStale
        );
        // A timed-out attempt's late main-thread action is also invalidated.
        let fresh = generation.load(Ordering::SeqCst);
        assert_eq!(
            route_commit_gate(fresh, fresh, true),
            RouteCommitGate::RollbackStale
        );

        let mut state = RouteState::new();
        state.active = true;
        state.applying = true;
        state.manual_route = Some(VoiceRouteChoice::Speaker);
        state.external = ExternalAudioRoute::Bluetooth;
        state.last_audible = Some(false);
        state.session_category = Some(SessionCategory::Playback);
        state.pending_route_resample = true;
        state.pending_disconnect_confirm = true;
        state.pending_old_device_unavailable = true;
        state.pending_previous_external = Some(ExternalAudioRoute::Bluetooth);
        state.resample_attempts = 2;
        state.disconnect_confirm_attempts = 2;
        state.disconnect_builtin_confirmations = 1;
        state.resample_scheduled = true;
        rollback_route_state(&mut state);
        assert!(!state.active);
        assert!(!state.applying);
        assert_eq!(state.manual_route, None);
        assert_eq!(state.last_audible, None);
        assert_eq!(state.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(state.session_category, None);
        assert!(!state.pending_route_resample);
        assert!(!state.pending_disconnect_confirm);
        assert!(!state.pending_old_device_unavailable);
        assert_eq!(state.pending_previous_external, None);
        assert_eq!(state.resample_attempts, 0);
        assert_eq!(state.disconnect_confirm_attempts, 0);
        assert_eq!(state.disconnect_builtin_confirmations, 0);
        assert!(!state.resample_scheduled);
    }

    #[test]
    fn late_or_unfocused_proximity_enable_is_gated() {
        use std::sync::atomic::{AtomicU64, Ordering};

        // (a) UI beginAttempt order: set_proximity can arrive before set_route,
        // so an inactive session must not reject a live foreground enable.
        let entry = 2u64;
        assert!(proximity_enable_allowed(entry, entry, false, true));
        let mut state = RouteState::new();
        assert!(!state.active);
        assert!(proximity_enable_allowed(entry, entry, false, true));
        state.proximity_active = true;
        // set_route later commits and must leave proximity enabled.
        state.active = true;
        state.applying = false;
        assert!(state.active);
        assert!(state.proximity_active);

        // Timeout fallback cancels the late main-thread action.
        assert!(!proximity_enable_allowed(entry, entry, true, true));

        // (b) Release bumps the generation; a late enable is rejected and the
        // released state stays closed.
        let generation = AtomicU64::new(entry);
        generation.fetch_add(1, Ordering::SeqCst);
        let current = generation.load(Ordering::SeqCst);
        assert!(!proximity_enable_allowed(entry, current, false, true));
        let mut released = RouteState::new();
        released.active = true;
        released.proximity_active = true;
        rollback_route_state(&mut released);
        clear_proximity_state(&mut released);
        assert!(!released.active);
        assert!(!released.proximity_active);

        // (c) Background/non-Active app still rejects enabling.
        assert!(!proximity_enable_allowed(entry, entry, false, false));
    }

    #[test]
    fn set_route_events_emit_external_route_before_route_applied() {
        let connect = AppliedRoute {
            route: VoiceRoute::External,
            external: ExternalAudioRoute::Bluetooth,
            audible: true,
        };
        assert_eq!(
            route_applied_events(ExternalAudioRoute::None, connect),
            vec![
                VoiceRouteEvent::ExternalRoute {
                    external: ExternalAudioRoute::Bluetooth,
                },
                VoiceRouteEvent::RouteApplied {
                    route: VoiceRoute::External,
                    external: ExternalAudioRoute::Bluetooth,
                },
            ]
        );
        let disconnect = AppliedRoute {
            route: VoiceRoute::Earpiece,
            external: ExternalAudioRoute::None,
            audible: true,
        };
        assert_eq!(
            route_applied_events(ExternalAudioRoute::Wired, disconnect),
            vec![
                VoiceRouteEvent::ExternalRoute {
                    external: ExternalAudioRoute::None,
                },
                VoiceRouteEvent::RouteApplied {
                    route: VoiceRoute::Earpiece,
                    external: ExternalAudioRoute::None,
                },
            ]
        );
        let unchanged = AppliedRoute {
            route: VoiceRoute::Earpiece,
            external: ExternalAudioRoute::None,
            audible: true,
        };
        assert_eq!(
            route_applied_events(ExternalAudioRoute::None, unchanged),
            vec![VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::Earpiece,
                external: ExternalAudioRoute::None,
            }]
        );
    }

    #[test]
    fn every_interruption_is_forwarded_including_default_reason_without_hints() {
        // A real call/other-app interruption can arrive with the default
        // reason and no other-audio/secondary hint set yet. Never suppress it.
        for phase in [InterruptionPhase::Began, InterruptionPhase::Ended] {
            for reason in [None, Some(0), Some(1), Some(2), Some(4)] {
                for (other_audio, secondary_hint) in [
                    (false, false),
                    (true, false),
                    (false, true),
                    (true, true),
                ] {
                    assert_eq!(
                        interruption_decision(
                            phase,
                            reason,
                            other_audio,
                            secondary_hint
                        ),
                        InterruptionDecision::Emit,
                        "phase={phase:?} reason={reason:?} other={other_audio} secondary={secondary_hint}"
                    );
                }
            }
        }
    }

    #[test]
    fn playback_probe_is_only_for_initial_start_and_active_toggles_only_override_output() {
        // Initial start (no audio playing yet): probe Playback for either
        // local choice so Bluetooth A2DP can be detected.
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            assert_eq!(
                session_apply_plan(requested, false, ExternalAudioRoute::None, None),
                SessionApplyPlan::ProbePlayback
            );
        }
        // On a handset every local route, including external audio, settles
        // in PlayAndRecord. The probe only reports the external route; a later
        // disconnect never needs a mid-playback category switch.
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            for external in [
                ExternalAudioRoute::None,
                ExternalAudioRoute::Bluetooth,
                ExternalAudioRoute::Wired,
            ] {
                assert_eq!(
                    category_after_probe(requested, external, true),
                    SessionCategory::PlayAndRecord,
                    "requested={requested:?} external={external:?}"
                );
            }
        }
        assert_eq!(
            category_after_probe(
                VoiceRouteChoice::Speaker,
                ExternalAudioRoute::None,
                false
            ),
            SessionCategory::Playback
        );
        assert_eq!(
            category_after_probe(
                VoiceRouteChoice::Earpiece,
                ExternalAudioRoute::None,
                false
            ),
            SessionCategory::PlayAndRecord
        );
        assert_eq!(
            category_after_probe(
                VoiceRouteChoice::Earpiece,
                ExternalAudioRoute::Bluetooth,
                false
            ),
            SessionCategory::Playback
        );
        assert_eq!(
            output_override_after_probe(
                VoiceRouteChoice::Earpiece,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::None
        );
        assert_eq!(
            output_override_after_probe(
                VoiceRouteChoice::Earpiece,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::Bluetooth
            ),
            SessionOutputOverride::None
        );
        // Initial Speaker on PlayAndRecord also starts with override None; the
        // Speaker override is only applied after the bounded confirmation.
        assert_eq!(
            output_override_after_probe(
                VoiceRouteChoice::Speaker,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::None
        );
        // External output takes precedence over the handset speaker request.
        assert_eq!(
            output_override_after_probe(
                VoiceRouteChoice::Speaker,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::Bluetooth
            ),
            SessionOutputOverride::None
        );
        assert_eq!(
            output_override_after_probe(
                VoiceRouteChoice::Speaker,
                SessionCategory::Playback,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::None
        );

        // While active, an earpiece request on an existing PlayAndRecord
        // session only changes the override; it never reconfigures category
        // or reactivates the session.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::Bluetooth,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        // An active Playback session cannot become PlayAndRecord without the
        // risky reconfiguration path; such an unexpected state fails closed.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::Playback)
            ),
            SessionApplyPlan::FailClosed
        );
        assert_eq!(
            session_apply_plan(VoiceRouteChoice::Earpiece, true, ExternalAudioRoute::None, None),
            SessionApplyPlan::FailClosed
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::Bluetooth,
                Some(SessionCategory::Playback)
            ),
            SessionApplyPlan::KeepPlayback
        );

        // Active speaker toggle on the active PlayAndRecord session uses only
        // the speaker override; it never switches to Playback/setActive while
        // WebKit is playing (finding-002).
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::Speaker)
        );
        // External audio still wins: on a PlayAndRecord session it keeps the
        // default/None override; on an existing Playback route it stays there.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::Bluetooth,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::Bluetooth,
                Some(SessionCategory::Playback)
            ),
            SessionApplyPlan::KeepPlayback
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::Playback)
            ),
            SessionApplyPlan::KeepPlayback
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                None
            ),
            SessionApplyPlan::FailClosed
        );
    }

    #[test]
    fn speaker_toggle_regression_uses_only_output_override_on_active_play_and_record() {
        // finding-002: a speaker toggle on an active PlayAndRecord session must
        // change only overrideOutputAudioPort(.Speaker), never reconfigure the
        // category or call setActive while WebKit is playing.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::Speaker)
        );
        // Toggling back to the earpiece stays on the same session and returns
        // to the receiver with only overrideOutputAudioPort(.None).
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        // The active speaker plans never probe or reconfigure the category;
        // known categories only keep or override, unknown fails closed.
        for current in [
            Some(SessionCategory::PlayAndRecord),
            Some(SessionCategory::Playback),
        ] {
            let plan = session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                current,
            );
            assert_ne!(plan, SessionApplyPlan::ProbePlayback, "current={current:?}");
        }
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                None
            ),
            SessionApplyPlan::FailClosed
        );
        // External priority is preserved: no speaker override is applied on a
        // PlayAndRecord session while an external device is present.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::Bluetooth,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
    }

    #[test]
    fn external_disconnect_keeps_play_and_record_and_active_unknown_fails_closed() {
        // Rhea finding-002 blocker: a handset session with an external device
        // already uses PlayAndRecord, so an external disconnect keeps the same
        // category and only clears/changes the output override; it never
        // reconfigures category or calls setActive while WebKit is playing.
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            assert_eq!(
                category_after_probe(requested, ExternalAudioRoute::Bluetooth, true),
                SessionCategory::PlayAndRecord
            );
            assert_eq!(
                output_override_after_probe(
                    requested,
                    SessionCategory::PlayAndRecord,
                    ExternalAudioRoute::Bluetooth
                ),
                SessionOutputOverride::None
            );
        }
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::None)
        );
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::PlayAndRecord)
            ),
            SessionApplyPlan::PlayAndRecordOverride(SessionOutputOverride::Speaker)
        );
        // Unexpected active Playback + earpiece/no-external or unknown
        // category states fail closed instead of calling setCategory.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Earpiece,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::Playback)
            ),
            SessionApplyPlan::FailClosed
        );
        for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
            assert_eq!(
                session_apply_plan(requested, true, ExternalAudioRoute::None, None),
                SessionApplyPlan::FailClosed,
                "requested={requested:?}"
            );
        }
        // A tablet speaker disconnect stays in Playback without overriding.
        assert_eq!(
            session_apply_plan(
                VoiceRouteChoice::Speaker,
                true,
                ExternalAudioRoute::None,
                Some(SessionCategory::Playback)
            ),
            SessionApplyPlan::KeepPlayback
        );
    }

    #[test]
    fn desired_output_override_clears_speaker_when_external_is_present() {
        assert_eq!(
            desired_output_override(
                VoiceRouteChoice::Speaker,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::Speaker
        );
        for external in [ExternalAudioRoute::Bluetooth, ExternalAudioRoute::Wired] {
            assert_eq!(
                desired_output_override(
                    VoiceRouteChoice::Speaker,
                    SessionCategory::PlayAndRecord,
                    external
                ),
                SessionOutputOverride::None,
                "external={external:?}"
            );
        }
        assert_eq!(
            desired_output_override(
                VoiceRouteChoice::Earpiece,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::None
        );
        assert_eq!(
            desired_output_override(
                VoiceRouteChoice::Earpiece,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::Bluetooth
            ),
            SessionOutputOverride::None
        );
        assert_eq!(
            desired_output_override(
                VoiceRouteChoice::Speaker,
                SessionCategory::Playback,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::None
        );
    }

    #[test]
    fn active_external_connect_clears_speaker_override_only_on_play_and_record() {
        for external in [ExternalAudioRoute::Bluetooth, ExternalAudioRoute::Wired] {
            assert_eq!(
                active_external_connect_override(SessionCategory::PlayAndRecord, external),
                Some(SessionOutputOverride::None),
                "external={external:?}"
            );
            assert_eq!(
                active_external_connect_override(SessionCategory::Playback, external),
                None,
                "external={external:?}"
            );
        }
        assert_eq!(
            active_external_connect_override(
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            None
        );
    }

    #[test]
    fn bluetooth_external_route_is_reported_for_both_local_choices() {
        for port in [
            "BluetoothA2DP",
            "BluetoothA2DPOutput",
            "HeadphonesBT",
            "HeadsetBT",
        ] {
            let external = classify_external_port_types(&[port]);
            assert_eq!(external, ExternalAudioRoute::Bluetooth, "port={port}");
            for requested in [VoiceRouteChoice::Earpiece, VoiceRouteChoice::Speaker] {
                let route = route_applied_for_request(requested, external);
                assert_eq!(route, VoiceRoute::External, "port={port}");
                let events = route_applied_events(
                    ExternalAudioRoute::None,
                    AppliedRoute {
                        route,
                        external,
                        audible: true,
                    },
                );
                assert_eq!(
                    events,
                    vec![
                        VoiceRouteEvent::ExternalRoute {
                            external: ExternalAudioRoute::Bluetooth,
                        },
                        VoiceRouteEvent::RouteApplied {
                            route: VoiceRoute::External,
                            external: ExternalAudioRoute::Bluetooth,
                        },
                    ],
                    "port={port}"
                );
            }
        }
        assert_eq!(
            route_after_external_change(ExternalAudioRoute::Bluetooth, FormFactor::Handset),
            VoiceRoute::External
        );
        assert_eq!(
            route_after_external_change(ExternalAudioRoute::None, FormFactor::Handset),
            VoiceRoute::Earpiece
        );
    }

    #[test]
    fn every_event_json_matches_contract_shape() {
        assert_eq!(
            json(&VoiceRouteEvent::Proximity { near: true }),
            r#"{"type":"proximity","near":true}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::ExternalRoute {
                external: ExternalAudioRoute::Bluetooth,
            }),
            r#"{"type":"externalRoute","external":"bluetooth"}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::Interruption {
                phase: InterruptionPhase::Began,
            }),
            r#"{"type":"interruption","phase":"began"}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::Interruption {
                phase: InterruptionPhase::Ended,
            }),
            r#"{"type":"interruption","phase":"ended"}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::Audibility { audible: false }),
            r#"{"type":"audibility","audible":false}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::Suspended),
            r#"{"type":"suspended"}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Car,
            }),
            r#"{"type":"routeApplied","route":"external","external":"car"}"#
        );
        assert_eq!(
            json(&VoiceRouteEvent::RouteFailed {
                requested: VoiceRouteChoice::Earpiece,
                reason: VoiceRouteFailureReason::Route,
            }),
            r#"{"type":"routeFailed","requested":"earpiece","reason":"route"}"#
        );
        for (reason, expected) in [
            (VoiceRouteFailureReason::Unavailable, "unavailable"),
            (VoiceRouteFailureReason::Session, "session"),
            (VoiceRouteFailureReason::Route, "route"),
            (VoiceRouteFailureReason::Other, "other"),
        ] {
            assert_eq!(
                json(&reason),
                format!("\"{expected}\"")
            );
        }
    }
}
