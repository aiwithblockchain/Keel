//! iOS voice output routing shell.
//!
//! The shared UI owns the voice-route state machine and the `<audio>` element;
//! this module applies the iOS audio session route, proximity sensing,
//! interruption/route-change observation and lifecycle suspension. Every output
//! goes through the `voice-route-event` Tauri event; every call failure fails
//! closed and no failure path panics.
//!
//! Feature-gap workaround: `Cargo.toml` does not enable `objc2-ui-kit`'s
//! `UIDevice` or `objc2-avf-audio`'s `AVAudioSessionRoute` features, so those
//! selectors (`UIDevice.currentDevice`, `userInterfaceIdiom`, proximity
//! monitoring/state, `AVAudioSession.currentRoute.outputs`,
//! `overrideOutputAudioPort:error:`) are reached through `objc2::msg_send!`.
//! Everything else uses the typed bindings already enabled.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

pub const VOICE_ROUTE_EVENT: &str = "voice-route-event";
const SILENT_VOLUME_THRESHOLD: f32 = 0.01;

static APP: OnceLock<AppHandle> = OnceLock::new();
static STATE: Mutex<RouteState> = Mutex::new(RouteState::new());
static ROUTE_GENERATION: AtomicU64 = AtomicU64::new(0);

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
    manual_route: Option<VoiceRouteChoice>,
    external: ExternalAudioRoute,
    last_audible: Option<bool>,
    proximity_active: bool,
    last_proximity: Option<bool>,
    session_category: Option<SessionCategory>,
}

impl RouteState {
    const fn new() -> Self {
        Self {
            active: false,
            applying: false,
            manual_route: None,
            external: ExternalAudioRoute::None,
            last_audible: None,
            proximity_active: false,
            last_proximity: None,
            session_category: None,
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
fn rollback_route_state(state: &mut RouteState) {
    state.active = false;
    state.applying = false;
    state.manual_route = None;
    state.last_audible = None;
    state.session_category = None;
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
/// public `BluetoothA2DP`/`BluetoothHFP`/`BluetoothLE` port type names.
#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
pub(crate) fn classify_external_port_types(ports: &[&str]) -> ExternalAudioRoute {
    let mut wired = false;
    let mut bluetooth = false;
    let mut car = false;
    for port in ports {
        match *port {
            "Headphones" | "HeadsetMic" | "LineOut" | "USBAudio" | "HDMI" | "DisplayPort" => {
                wired = true
            }
            "BluetoothA2DP"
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
    requested: VoiceRouteChoice,
    category: SessionCategory,
    external: ExternalAudioRoute,
) -> SessionOutputOverride {
    desired_output_override(requested, category, external)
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
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || capabilities(&app))
        .await
        .unwrap_or_else(|_| unsupported_capabilities())
}

#[tauri::command]
pub async fn voice_route_set_route(app: AppHandle, route: String) -> bool {
    let entry_generation = capture_route_generation();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        set_route(&app, &route, entry_generation)
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn voice_route_set_proximity(app: AppHandle, active: bool) {
    let entry_generation = capture_route_generation();
    let app = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        set_proximity(&app, active, entry_generation)
    })
    .await;
}

#[tauri::command]
pub async fn voice_route_release(app: AppHandle) {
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
    use std::sync::Arc;
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, ProtocolObject};
    use objc2::{msg_send, MainThreadMarker};
    use objc2_avf_audio::{
        AVAudioSession, AVAudioSessionCategoryOptions, AVAudioSessionCategoryPlayAndRecord,
        AVAudioSessionCategoryPlayback, AVAudioSessionInterruptionNotification,
        AVAudioSessionInterruptionReasonKey, AVAudioSessionInterruptionTypeKey,
        AVAudioSessionModeDefault, AVAudioSessionPortOverride,
        AVAudioSessionRouteChangeNotification, AVAudioSessionSetActiveOptions,
    };
    use objc2_foundation::{
        NSArray, NSError, NSNotification, NSNotificationCenter, NSNotificationName,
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

    static PROXIMITY_GEN: AtomicU64 = AtomicU64::new(0);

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

    fn install_on_main(_app: AppHandle) {
        let Some(_mtm) = MainThreadMarker::new() else {
            return;
        };
        let center = NSNotificationCenter::defaultCenter();
        let main_queue = NSOperationQueue::mainQueue();

        let route_block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            if MainThreadMarker::new().is_none() {
                return;
            }
            handle_route_change_on_main();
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

        let external = current_external_route_on_main();
        with_state(|state| {
            state.external = external;
            state.last_audible = None;
            state.session_category = None;
        });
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

    fn current_external_route_on_main() -> ExternalAudioRoute {
        if MainThreadMarker::new().is_none() {
            return ExternalAudioRoute::None;
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        // SAFETY: AVAudioSessionRoute is not enabled in the manifest; reading
        // currentRoute/outputs/portType on the main thread is the same data.
        let route: *mut AnyObject = unsafe { msg_send![&*session, currentRoute] };
        if route.is_null() {
            return ExternalAudioRoute::None;
        }
        let outputs_ptr: *mut AnyObject = unsafe { msg_send![route, outputs] };
        if outputs_ptr.is_null() {
            return ExternalAudioRoute::None;
        }
        let outputs: &NSArray<AnyObject> =
            unsafe { &*(outputs_ptr as *const NSArray<AnyObject>) };
        let count = outputs.count();
        let mut names: Vec<String> = Vec::new();
        for index in 0..count {
            let port = outputs.objectAtIndex(index);
            let port_type: *mut NSString = unsafe { msg_send![&*port, portType] };
            if port_type.is_null() {
                continue;
            }
            // SAFETY: portType is an immutable NSString for the call.
            let name = unsafe { &*port_type }.to_string();
            names.push(name);
        }
        let borrowed: Vec<&str> = names.iter().map(String::as_str).collect();
        classify_external_port_types(&borrowed)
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
        // SAFETY: typed binding is gated behind the unavailable
        // AVAudioSessionRoute feature; overrideOutputAudioPort:error: takes
        // the NSUInteger port override plus an optional NSError out-pointer.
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

    fn activate_session_on_main(session: &AVAudioSession) -> Result<(), VoiceRouteFailureReason> {
        unsafe {
            session.setActive_withOptions_error(true, AVAudioSessionSetActiveOptions::empty())
        }
        .map_err(|_| VoiceRouteFailureReason::Session)
    }

    fn apply_playback_session_on_main(
        session: &AVAudioSession,
        playback: &NSString,
        mode: &NSString,
    ) -> Result<(), VoiceRouteFailureReason> {
        // MixWithOthers keeps this route-holding session alive while the
        // same-app WKWebView GPU process starts its MediaPlayback session;
        // without it WebKit preempts us and our interruption event pauses the
        // UI before any sound is heard.
        configure_category_on_main(
            session,
            playback,
            mode,
            AVAudioSessionCategoryOptions::MixWithOthers,
        )?;
        activate_session_on_main(session)
    }

    fn apply_play_and_record_session_on_main(
        session: &AVAudioSession,
        play_and_record: &NSString,
        mode: &NSString,
        output: SessionOutputOverride,
    ) -> Result<(), VoiceRouteFailureReason> {
        // PlayAndRecord does not route A2DP unless explicitly allowed. Only
        // A2DP is enabled here; AllowBluetooth (HFP) stays off so we never
        // preempt an HFP call route.
        configure_category_on_main(
            session,
            play_and_record,
            mode,
            AVAudioSessionCategoryOptions::MixWithOthers
                | AVAudioSessionCategoryOptions::AllowBluetoothA2DP,
        )?;
        activate_session_on_main(session)?;
        override_output_port_on_main(session, output)
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct AppliedSession {
        category: SessionCategory,
        output: SessionOutputOverride,
        probed_external: Option<ExternalAudioRoute>,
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
            external = current_external_route_on_main();
        }
        let desired = desired_output_override(requested, category, external);
        if desired == output {
            Ok((output, external))
        } else {
            Err(VoiceRouteFailureReason::Route)
        }
    }

    fn apply_session_choice_on_main(
        requested: VoiceRouteChoice,
        plan: SessionApplyPlan,
        handset: bool,
    ) -> Result<AppliedSession, VoiceRouteFailureReason> {
        let session = unsafe { AVAudioSession::sharedInstance() };
        let mode =
            unsafe { AVAudioSessionModeDefault }.ok_or(VoiceRouteFailureReason::Unavailable)?;
        let playback =
            unsafe { AVAudioSessionCategoryPlayback }.ok_or(VoiceRouteFailureReason::Unavailable)?;
        let play_and_record = unsafe { AVAudioSessionCategoryPlayAndRecord }
            .ok_or(VoiceRouteFailureReason::Unavailable)?;
        match plan {
            SessionApplyPlan::ProbePlayback => {
                // Safe only before audio is playing: Playback implicitly allows
                // Bluetooth A2DP and lets us detect an external output before
                // committing the handset default.
                apply_playback_session_on_main(&session, playback, mode)?;
                let probed_external = current_external_route_on_main();
                let category = category_after_probe(requested, probed_external, handset);
                let output = match category {
                    SessionCategory::Playback => SessionOutputOverride::None,
                    SessionCategory::PlayAndRecord => {
                        let output = output_override_after_probe(
                            requested,
                            category,
                            probed_external,
                        );
                        apply_play_and_record_session_on_main(
                            &session,
                            play_and_record,
                            mode,
                            output,
                        )?;
                        output
                    }
                };
                Ok(AppliedSession {
                    category,
                    output,
                    probed_external: Some(probed_external),
                })
            }
            SessionApplyPlan::KeepPlayback => {
                // The session is already active in Playback; calling
                // setCategory/setActive again while WebKit plays can make the
                // system interrupt WebKit's own MediaPlayback session.
                Ok(AppliedSession {
                    category: SessionCategory::Playback,
                    output: SessionOutputOverride::None,
                    probed_external: None,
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
                })
            }
            SessionApplyPlan::FailClosed => Err(VoiceRouteFailureReason::Session),
        }
    }

    fn deactivate_session_on_main() {
        if MainThreadMarker::new().is_none() {
            return;
        }
        let session = unsafe { AVAudioSession::sharedInstance() };
        let _ = unsafe {
            session.setActive_withOptions_error(
                false,
                AVAudioSessionSetActiveOptions::NotifyOthersOnDeactivation,
            )
        };
    }

    fn attempt_still_live(entry_generation: u64, cancelled: &AtomicBool) -> bool {
        route_commit_gate(
            entry_generation,
            capture_route_generation(),
            cancelled.load(Ordering::SeqCst),
        ) == RouteCommitGate::Commit
    }

    fn rollback_route_session_on_main() {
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
    ) -> bool {
        let live = attempt_still_live(entry_generation, cancelled);
        if release_session || !live {
            rollback_route_session_on_main();
        } else {
            with_state(|state| state.applying = false);
        }
        if live {
            emit(VoiceRouteEvent::RouteFailed { requested, reason });
        }
        false
    }

    fn set_route_on_main(
        requested: VoiceRouteChoice,
        entry_generation: u64,
        cancelled: Arc<AtomicBool>,
    ) -> bool {
        if !attempt_still_live(entry_generation, &cancelled) {
            return false;
        }
        let Some(mtm) = MainThreadMarker::new() else {
            return fail_set_route_on_main(
                requested,
                VoiceRouteFailureReason::Other,
                false,
                entry_generation,
                &cancelled,
            );
        };
        let application = UIApplication::sharedApplication(mtm);
        if application.applicationState() != UIApplicationState::Active {
            return fail_set_route_on_main(
                requested,
                VoiceRouteFailureReason::Session,
                false,
                entry_generation,
                &cancelled,
            );
        }
        let form_factor = current_device_form_factor_on_main();
        if matches!(requested, VoiceRouteChoice::Earpiece)
            && !matches!(form_factor, FormFactor::Handset)
        {
            return fail_set_route_on_main(
                requested,
                VoiceRouteFailureReason::Unavailable,
                false,
                entry_generation,
                &cancelled,
            );
        }
        if !attempt_still_live(entry_generation, &cancelled) {
            return false;
        }
        let handset = matches!(form_factor, FormFactor::Handset);
        let (active, known_external, current_category) = with_state(|state| {
            (state.active, state.external, state.session_category)
        });
        let plan = session_apply_plan(requested, active, known_external, current_category);
        with_state(|state| state.applying = true);
        let (external, audible, session_category) =
            match apply_session_choice_on_main(requested, plan, handset) {
                Ok(applied) => {
                    if !attempt_still_live(entry_generation, &cancelled) {
                        rollback_route_session_on_main();
                        return false;
                    }
                    let mut external = current_external_route_on_main();
                    if let Some(probed) = applied.probed_external {
                        if probed != ExternalAudioRoute::None
                            && external == ExternalAudioRoute::None
                        {
                            // The post-apply route sample can still show the
                            // built-in receiver while A2DP settles; keep the
                            // probed external output and its override policy.
                            external = probed;
                        }
                    }
                    let (_, external) = match reconcile_output_override_on_main(
                        requested,
                        applied.category,
                        applied.output,
                        external,
                    ) {
                        Ok(reconciled) => reconciled,
                        Err(reason) => {
                            return fail_set_route_on_main(
                                requested,
                                reason,
                                true,
                                entry_generation,
                                &cancelled,
                            );
                        }
                    };
                    let category = applied.category;
                    let audible = sample_audibility_on_main();
                    if external != ExternalAudioRoute::None {
                        // An external device takes priority over the earpiece
                        // proximity shield; keep it off even if the UI's
                        // proximity-enable call raced with this route attempt.
                        stop_proximity_on_main();
                    }
                    (external, audible, category)
                }
                Err(reason) => {
                    return fail_set_route_on_main(
                        requested,
                        reason,
                        true,
                        entry_generation,
                        &cancelled,
                    );
                }
            };
        if !attempt_still_live(entry_generation, &cancelled) {
            rollback_route_session_on_main();
            return false;
        }
        let applied = AppliedRoute {
            route: route_applied_for_request(requested, external),
            external,
            audible,
        };
        let previous_external = with_state(|state| state.external);
        let events = route_applied_events(previous_external, applied);
        with_state(|state| {
            state.active = true;
            state.applying = false;
            state.manual_route = Some(requested);
            state.external = applied.external;
            state.last_audible = None;
            state.session_category = Some(session_category);
        });
        for event in events {
            emit(event);
        }
        maybe_emit_audibility(applied.audible);
        true
    }

    pub(super) fn set_route(
        app: &AppHandle,
        requested: VoiceRouteChoice,
        entry_generation: u64,
    ) -> bool {
        let cancelled = Arc::new(AtomicBool::new(false));
        let action_cancelled = Arc::clone(&cancelled);
        let result = on_main_result(app, move || {
            set_route_on_main(requested, entry_generation, action_cancelled)
        });
        match result {
            Some(applied) => applied,
            None => {
                cancelled.store(true, Ordering::SeqCst);
                if route_commit_gate(
                    entry_generation,
                    capture_route_generation(),
                    false,
                ) == RouteCommitGate::RollbackStale
                {
                    return false;
                }
                emit(VoiceRouteEvent::RouteFailed {
                    requested,
                    reason: VoiceRouteFailureReason::Other,
                });
                false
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
        let external = current_external_route_on_main();
        let audible = sample_audibility_on_main();
        with_state(|state| {
            if !state.applying {
                state.external = external;
            }
        });
        supported_capabilities(form_factor, external, audible)
    }

    pub(super) fn capabilities(app: &AppHandle) -> VoiceRouteCapabilities {
        on_main_result(app, capabilities_on_main).unwrap_or_else(unsupported_capabilities)
    }

    fn handle_route_change_on_main() {
        let external = current_external_route_on_main();
        let applying = with_state(|state| state.applying);
        if applying {
            // The in-flight apply compares and emits any externalRoute event
            // itself; do not change the snapshot silently while applying.
            return;
        }
        let previous = with_state(|state| state.external);
        if previous == external {
            maybe_emit_audibility(sample_audibility_on_main());
            return;
        }
        let (active, _manual) = with_state(|state| {
            state.external = external;
            (state.active, state.manual_route)
        });
        if external != ExternalAudioRoute::None {
            stop_proximity_on_main();
        }
        emit(VoiceRouteEvent::ExternalRoute { external });
        let form_factor = current_device_form_factor_on_main();
        let effective = route_after_external_change(external, form_factor);
        if active && external != ExternalAudioRoute::None {
            let Some(category) = with_state(|state| state.session_category) else {
                release_on_main(true);
                return;
            };
            if let Some(output) = active_external_connect_override(category, external) {
                let session = unsafe { AVAudioSession::sharedInstance() };
                if override_output_port_on_main(&session, output).is_err() {
                    release_on_main(true);
                    return;
                }
            }
        }
        if active && external == ExternalAudioRoute::None {
            let choice = match effective {
                VoiceRoute::Earpiece => Some(VoiceRouteChoice::Earpiece),
                VoiceRoute::Speaker => Some(VoiceRouteChoice::Speaker),
                VoiceRoute::External => None,
            };
            if let Some(choice) = choice {
                let current_category = with_state(|state| {
                    state.applying = true;
                    state.session_category
                });
                let plan = session_apply_plan(choice, true, external, current_category);
                let handset = matches!(form_factor, FormFactor::Handset);
                match apply_session_choice_on_main(choice, plan, handset) {
                    Ok(applied) => with_state(|state| {
                        state.applying = false;
                        state.session_category = Some(applied.category);
                    }),
                    Err(reason) => {
                        with_state(|state| state.applying = false);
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
        if with_state(|state| state.external != ExternalAudioRoute::None)
            || current_external_route_on_main() != ExternalAudioRoute::None
        {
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
        assert_eq!(
            classify_external_port_types(&["BluetoothA2DP"]),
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
        rollback_route_state(&mut state);
        assert!(!state.active);
        assert!(!state.applying);
        assert_eq!(state.manual_route, None);
        assert_eq!(state.last_audible, None);
        assert_eq!(state.external, ExternalAudioRoute::Bluetooth);
        assert_eq!(state.session_category, None);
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
        assert_eq!(
            output_override_after_probe(
                VoiceRouteChoice::Speaker,
                SessionCategory::PlayAndRecord,
                ExternalAudioRoute::None
            ),
            SessionOutputOverride::Speaker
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
        for port in ["BluetoothA2DP", "HeadphonesBT", "HeadsetBT"] {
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
