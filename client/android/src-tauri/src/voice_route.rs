//! Android voice output routing bridge.
//!
//! The Kotlin session (`KeelVoiceRoute`) owns AudioManager route control,
//! external-device observation, proximity screen blanking and audibility
//! reporting; the WebView's Chromium AudioFocusDelegate owns system audio
//! focus, so the Android shell neither requests/abandons focus nor emits
//! `interruption` callbacks. It reports changes through `nativeVoiceEvent`
//! below. This module parses those callback tuples, emits the `voice-route`
//! Tauri event, and exposes the commands the TS adapter calls.
//!
//! The callback whitelist in `event_from_kind_value` still accepts legacy
//! `interruption` `began`/`ended` tuples even though current Kotlin does not
//! emit them. Capability answers use the six-field
//! `supported|formFactor|hasEarpiece|hasProximity|external|audible` tuple.
//! A well-formed `supported=false` answer keeps the reported hardware,
//! external-device and audibility fields (route control is unavailable, but
//! the UI still needs the live muted state and external route); malformed or
//! transport-failed answers normalize to `unsupported_capabilities`. Every
//! parse/transport failure fails closed.

use std::sync::OnceLock;

use tauri::{AppHandle, Emitter};

const VOICE_ROUTE_EVENT: &str = "voice-route";

static APP: OnceLock<AppHandle> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VoiceRoute {
    Earpiece,
    Speaker,
    External,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VoiceRouteChoice {
    Earpiece,
    Speaker,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ExternalAudioRoute {
    None,
    Wired,
    Bluetooth,
    Car,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum VoiceRouteFailureReason {
    Unavailable,
    Session,
    Route,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum FormFactor {
    Handset,
    Tablet,
    DesktopWeb,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum InterruptionPhase {
    Began,
    Ended,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VoiceRouteCapabilities {
    pub supported: bool,
    pub form_factor: FormFactor,
    pub has_earpiece: bool,
    pub has_proximity: bool,
    pub external: ExternalAudioRoute,
    pub audible: bool,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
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

#[derive(Clone, Debug, PartialEq)]
enum SetRouteOutcome {
    Applied {
        route: VoiceRoute,
        external: ExternalAudioRoute,
    },
    Failed {
        reason: VoiceRouteFailureReason,
    },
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

pub(crate) fn attach(app: AppHandle) {
    let _ = APP.set(app);
}

fn emit(event: VoiceRouteEvent) {
    if let Some(app) = APP.get() {
        let _ = app.emit(VOICE_ROUTE_EVENT, event);
    }
}

fn parse_form_factor(value: &str) -> Option<FormFactor> {
    match value {
        "handset" => Some(FormFactor::Handset),
        "tablet" => Some(FormFactor::Tablet),
        "desktop-web" => Some(FormFactor::DesktopWeb),
        _ => None,
    }
}

fn parse_external_route(value: &str) -> Option<ExternalAudioRoute> {
    match value {
        "none" => Some(ExternalAudioRoute::None),
        "wired" => Some(ExternalAudioRoute::Wired),
        "bluetooth" => Some(ExternalAudioRoute::Bluetooth),
        "car" => Some(ExternalAudioRoute::Car),
        _ => None,
    }
}

fn parse_route(value: &str) -> Option<VoiceRoute> {
    match value {
        "earpiece" => Some(VoiceRoute::Earpiece),
        "speaker" => Some(VoiceRoute::Speaker),
        "external" => Some(VoiceRoute::External),
        _ => None,
    }
}

pub(crate) fn parse_route_choice(value: &str) -> Option<VoiceRouteChoice> {
    match value {
        "earpiece" => Some(VoiceRouteChoice::Earpiece),
        "speaker" => Some(VoiceRouteChoice::Speaker),
        _ => None,
    }
}

fn parse_failure_reason(value: &str) -> Option<VoiceRouteFailureReason> {
    match value {
        "unavailable" => Some(VoiceRouteFailureReason::Unavailable),
        "session" => Some(VoiceRouteFailureReason::Session),
        "route" => Some(VoiceRouteFailureReason::Route),
        "other" => Some(VoiceRouteFailureReason::Other),
        _ => None,
    }
}

fn parse_bit(value: &str) -> Option<bool> {
    match value {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    }
}

fn parse_capabilities(raw: &str) -> VoiceRouteCapabilities {
    let parts: Vec<&str> = raw.split('|').collect();
    if parts.len() != 6 {
        return unsupported_capabilities();
    }
    let (Some(supported), Some(form_factor), Some(has_earpiece), Some(has_proximity), Some(external), Some(audible)) = (
        parse_bit(parts[0]),
        parse_form_factor(parts[1]),
        parse_bit(parts[2]),
        parse_bit(parts[3]),
        parse_external_route(parts[4]),
        parse_bit(parts[5]),
    ) else {
        return unsupported_capabilities();
    };
    VoiceRouteCapabilities {
        supported,
        form_factor,
        has_earpiece,
        has_proximity,
        external,
        audible,
    }
}

fn parse_set_route_reply(raw: &str) -> SetRouteOutcome {
    let parts: Vec<&str> = raw.split('|').collect();
    match parts.as_slice() {
        ["OK", route, external] => match (parse_route(route), parse_external_route(external)) {
            (Some(route), Some(external)) => SetRouteOutcome::Applied { route, external },
            _ => SetRouteOutcome::Failed {
                reason: VoiceRouteFailureReason::Other,
            },
        },
        ["FAIL", reason, _, _] => SetRouteOutcome::Failed {
            reason: parse_failure_reason(reason).unwrap_or(VoiceRouteFailureReason::Other),
        },
        _ => SetRouteOutcome::Failed {
            reason: VoiceRouteFailureReason::Other,
        },
    }
}

/// Whitelist for `nativeVoiceEvent(kind, value)` tuples. Current Kotlin emits
/// `proximity`, `external`, `audibility`, `suspended`, `routeApplied` and
/// `routeFailed`; `interruption` `began`/`ended` remains accepted here as a
/// legacy tuple even though the Android shell no longer emits it (the WebView
/// owns audio focus). Unknown or malformed tuples return `None` and are dropped.
fn event_from_kind_value(kind: &str, value: &str) -> Option<VoiceRouteEvent> {
    match kind {
        "proximity" => match value {
            "near" => Some(VoiceRouteEvent::Proximity { near: true }),
            "far" => Some(VoiceRouteEvent::Proximity { near: false }),
            _ => None,
        },
        "external" => parse_external_route(value)
            .map(|external| VoiceRouteEvent::ExternalRoute { external }),
        "interruption" => match value {
            "began" => Some(VoiceRouteEvent::Interruption {
                phase: InterruptionPhase::Began,
            }),
            "ended" => Some(VoiceRouteEvent::Interruption {
                phase: InterruptionPhase::Ended,
            }),
            _ => None,
        },
        "audibility" => match value {
            "audible" => Some(VoiceRouteEvent::Audibility { audible: true }),
            "muted" => Some(VoiceRouteEvent::Audibility { audible: false }),
            _ => None,
        },
        "suspended" => {
            if value.is_empty() {
                Some(VoiceRouteEvent::Suspended)
            } else {
                None
            }
        }
        "routeApplied" => {
            let (route, external) = value.split_once('|')?;
            Some(VoiceRouteEvent::RouteApplied {
                route: parse_route(route)?,
                external: parse_external_route(external)?,
            })
        }
        "routeFailed" => {
            let (requested, reason) = value.split_once('|')?;
            Some(VoiceRouteEvent::RouteFailed {
                requested: parse_route_choice(requested)?,
                reason: parse_failure_reason(reason)?,
            })
        }
        _ => None,
    }
}

pub(crate) fn capabilities() -> VoiceRouteCapabilities {
    fetch_capabilities()
        .map(|raw| parse_capabilities(&raw))
        .unwrap_or_else(unsupported_capabilities)
}

pub(crate) fn set_route(route: &str) -> bool {
    let Some(requested) = parse_route_choice(route) else {
        return false;
    };
    let outcome = match device_set_route(route) {
        Some(raw) => parse_set_route_reply(&raw),
        None => SetRouteOutcome::Failed {
            reason: VoiceRouteFailureReason::Other,
        },
    };
    match outcome {
        SetRouteOutcome::Applied { route, external } => {
            emit(VoiceRouteEvent::RouteApplied { route, external });
            true
        }
        SetRouteOutcome::Failed { reason } => {
            publish_failure(requested, reason);
            false
        }
    }
}

pub(crate) fn publish_failure(requested: VoiceRouteChoice, reason: VoiceRouteFailureReason) {
    emit(VoiceRouteEvent::RouteFailed { requested, reason });
}

pub(crate) fn set_proximity(active: bool) {
    device_set_proximity(active);
}

pub(crate) fn release() {
    device_release();
}

#[cfg(target_os = "android")]
fn fetch_capabilities() -> Option<String> {
    jni_capabilities()
}

#[cfg(not(target_os = "android"))]
fn fetch_capabilities() -> Option<String> {
    None
}

#[cfg(target_os = "android")]
fn device_set_route(route: &str) -> Option<String> {
    jni_set_route(route)
}

#[cfg(not(target_os = "android"))]
fn device_set_route(_route: &str) -> Option<String> {
    None
}

#[cfg(target_os = "android")]
fn device_set_proximity(active: bool) {
    jni_set_proximity(active);
}

#[cfg(not(target_os = "android"))]
fn device_set_proximity(_active: bool) {}

#[cfg(target_os = "android")]
fn device_release() {
    jni_release();
}

#[cfg(not(target_os = "android"))]
fn device_release() {}

#[cfg(target_os = "android")]
use crate::platform::android::bridge::{class_by_name, with_env};
#[cfg(target_os = "android")]
use jni::objects::{JObject, JString, JValue};
#[cfg(target_os = "android")]
use jni::JNIEnv;
#[cfg(target_os = "android")]
use keel_platform::{PlatformError, PlatformErrorCode};

#[cfg(target_os = "android")]
const VOICE_CLASS: &str = "com.huaxia.keel.KeelVoiceRoute";

#[cfg(target_os = "android")]
fn jni_failure() -> PlatformError {
    PlatformError::new(PlatformErrorCode::Internal)
}

#[cfg(target_os = "android")]
fn read_string(env: &mut JNIEnv<'_>, value: &JString<'_>) -> Result<String, PlatformError> {
    env.get_string(value).map(String::from).map_err(|_| jni_failure())
}

#[cfg(target_os = "android")]
fn jni_capabilities() -> Option<String> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, VOICE_CLASS).map_err(|err| {
            let _ = env.exception_clear();
            err
        })?;
        let result = env.call_static_method(
            &class,
            "capabilities",
            "(Landroid/content/Context;)Ljava/lang/String;",
            &[JValue::Object(&context)],
        );
        let result = match result {
            Ok(value) => value,
            Err(_) => {
                let _ = env.exception_clear();
                return Err(jni_failure());
            }
        };
        let object = result.l().map_err(|_| jni_failure())?;
        if object.is_null() {
            return Err(jni_failure());
        }
        let text = JString::from(object);
        read_string(env, &text)
    })
    .ok()
}

#[cfg(target_os = "android")]
fn jni_set_route(route: &str) -> Option<String> {
    with_env(|env, context| {
        let class = class_by_name(env, &context, VOICE_CLASS).map_err(|err| {
            let _ = env.exception_clear();
            err
        })?;
        let route = env.new_string(route).map_err(|_| jni_failure())?;
        let result = env.call_static_method(
            &class,
            "setRoute",
            "(Ljava/lang/String;)Ljava/lang/String;",
            &[JValue::Object(&route)],
        );
        let result = match result {
            Ok(value) => value,
            Err(_) => {
                let _ = env.exception_clear();
                return Err(jni_failure());
            }
        };
        let object = result.l().map_err(|_| jni_failure())?;
        if object.is_null() {
            return Err(jni_failure());
        }
        let text = JString::from(object);
        read_string(env, &text)
    })
    .ok()
}

#[cfg(target_os = "android")]
fn jni_set_proximity(active: bool) {
    let _ = with_env(|env, context| {
        let class = class_by_name(env, &context, VOICE_CLASS).map_err(|err| {
            let _ = env.exception_clear();
            err
        })?;
        let result = env.call_static_method(
            &class,
            "setProximity",
            "(Z)Ljava/lang/String;",
            &[JValue::Bool(u8::from(active))],
        );
        match result {
            Ok(_) => Ok(()),
            Err(_) => {
                let _ = env.exception_clear();
                Err(jni_failure())
            }
        }
    });
}

#[cfg(target_os = "android")]
fn jni_release() {
    let _ = with_env(|env, context| {
        let class = class_by_name(env, &context, VOICE_CLASS).map_err(|err| {
            let _ = env.exception_clear();
            err
        })?;
        let result = env.call_static_method(&class, "release", "()Ljava/lang/String;", &[]);
        match result {
            Ok(_) => Ok(()),
            Err(_) => {
                let _ = env.exception_clear();
                Err(jni_failure())
            }
        }
    });
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_huaxia_keel_KeelVoiceRoute_nativeVoiceEvent(
    mut env: jni::JNIEnv<'_>,
    _this: JObject<'_>,
    kind: JString<'_>,
    value: JString<'_>,
) {
    let kind = match env.get_string(&kind) {
        Ok(text) => String::from(text),
        Err(_) => {
            let _ = env.exception_clear();
            return;
        }
    };
    let value = match env.get_string(&value) {
        Ok(text) => String::from(text),
        Err(_) => {
            let _ = env.exception_clear();
            return;
        }
    };
    if let Some(event) = event_from_kind_value(&kind, &value) {
        emit(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_capabilities_parse_all_fields() {
        let caps = parse_capabilities("1|handset|1|1|bluetooth|0");
        assert_eq!(
            caps,
            VoiceRouteCapabilities {
                supported: true,
                form_factor: FormFactor::Handset,
                has_earpiece: true,
                has_proximity: true,
                external: ExternalAudioRoute::Bluetooth,
                audible: false,
            }
        );
        assert_eq!(parse_capabilities("1|tablet|0|0|wired|1").form_factor, FormFactor::Tablet);
    }

    #[test]
    fn malformed_capabilities_fail_closed() {
        for raw in [
            "",
            "1|handset|1",
            "1|watch|1|1|none|1",
            "1|handset|1|1|hdmi|1",
            "1|handset|2|1|none|1",
            "0|handset|2|1|none|0",
        ] {
            assert_eq!(
                parse_capabilities(raw),
                unsupported_capabilities(),
                "raw={raw:?}"
            );
        }
        assert!(unsupported_capabilities().audible);
    }

    #[test]
    fn unsupported_capabilities_preserve_reported_route_and_audibility() {
        assert_eq!(
            parse_capabilities("0|handset|1|1|none|0"),
            VoiceRouteCapabilities {
                supported: false,
                form_factor: FormFactor::Handset,
                has_earpiece: true,
                has_proximity: true,
                external: ExternalAudioRoute::None,
                audible: false,
            }
        );
        assert_eq!(
            parse_capabilities("0|handset|1|1|bluetooth|1"),
            VoiceRouteCapabilities {
                supported: false,
                form_factor: FormFactor::Handset,
                has_earpiece: true,
                has_proximity: true,
                external: ExternalAudioRoute::Bluetooth,
                audible: true,
            }
        );
    }

    #[test]
    fn ok_route_reply_reports_applied_route_and_external() {
        assert_eq!(
            parse_set_route_reply("OK|earpiece|none"),
            SetRouteOutcome::Applied {
                route: VoiceRoute::Earpiece,
                external: ExternalAudioRoute::None,
            }
        );
        assert_eq!(
            parse_set_route_reply("OK|external|wired"),
            SetRouteOutcome::Applied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Wired,
            }
        );
    }

    #[test]
    fn failed_route_reply_preserves_known_reason_and_fails_closed() {
        assert_eq!(
            parse_set_route_reply("FAIL|route|speaker|none"),
            SetRouteOutcome::Failed {
                reason: VoiceRouteFailureReason::Route,
            }
        );
        assert_eq!(
            parse_set_route_reply("FAIL|session|none|none"),
            SetRouteOutcome::Failed {
                reason: VoiceRouteFailureReason::Session,
            }
        );
        assert_eq!(
            parse_set_route_reply("FAIL|unavailable|none|none"),
            SetRouteOutcome::Failed {
                reason: VoiceRouteFailureReason::Unavailable,
            }
        );
        for raw in ["FAIL|weird|speaker|none", "OK|external", "garbage", ""] {
            assert_eq!(
                parse_set_route_reply(raw),
                SetRouteOutcome::Failed {
                    reason: VoiceRouteFailureReason::Other,
                },
                "raw={raw:?}"
            );
        }
    }

    // Pins the full Rust whitelist, including legacy `interruption` tuples
    // that current Android Kotlin no longer emits; the remaining cases cover
    // every kind/value the shell reports today.
    #[test]
    fn event_whitelist_maps_every_kotlin_callback() {
        assert_eq!(
            event_from_kind_value("proximity", "near"),
            Some(VoiceRouteEvent::Proximity { near: true })
        );
        assert_eq!(
            event_from_kind_value("proximity", "far"),
            Some(VoiceRouteEvent::Proximity { near: false })
        );
        assert_eq!(
            event_from_kind_value("external", "car"),
            Some(VoiceRouteEvent::ExternalRoute {
                external: ExternalAudioRoute::Car,
            })
        );
        assert_eq!(
            event_from_kind_value("interruption", "began"),
            Some(VoiceRouteEvent::Interruption {
                phase: InterruptionPhase::Began,
            })
        );
        assert_eq!(
            event_from_kind_value("interruption", "ended"),
            Some(VoiceRouteEvent::Interruption {
                phase: InterruptionPhase::Ended,
            })
        );
        assert_eq!(
            event_from_kind_value("audibility", "muted"),
            Some(VoiceRouteEvent::Audibility { audible: false })
        );
        assert_eq!(
            event_from_kind_value("suspended", ""),
            Some(VoiceRouteEvent::Suspended)
        );
        assert_eq!(
            event_from_kind_value("routeApplied", "external|bluetooth"),
            Some(VoiceRouteEvent::RouteApplied {
                route: VoiceRoute::External,
                external: ExternalAudioRoute::Bluetooth,
            })
        );
        assert_eq!(
            event_from_kind_value("routeFailed", "speaker|route"),
            Some(VoiceRouteEvent::RouteFailed {
                requested: VoiceRouteChoice::Speaker,
                reason: VoiceRouteFailureReason::Route,
            })
        );
        assert_eq!(
            event_from_kind_value("routeFailed", "earpiece|route"),
            Some(VoiceRouteEvent::RouteFailed {
                requested: VoiceRouteChoice::Earpiece,
                reason: VoiceRouteFailureReason::Route,
            })
        );
    }

    #[test]
    fn unknown_or_malformed_callbacks_are_dropped() {
        for (kind, value) in [
            ("proximity", "maybe"),
            ("external", "hdmi"),
            ("interruption", "paused"),
            ("audibility", ""),
            ("suspended", "now"),
            ("routeApplied", "external"),
            ("routeApplied", "external|hdmi"),
            ("routeFailed", "speaker"),
            ("routeFailed", "speaker|weird"),
            ("routeFailed", "external|route"),
            ("unknown", "value"),
        ] {
            assert_eq!(event_from_kind_value(kind, value), None, "{kind}/{value}");
        }
    }

    #[test]
    fn route_choice_only_accepts_local_routes() {
        assert_eq!(parse_route_choice("earpiece"), Some(VoiceRouteChoice::Earpiece));
        assert_eq!(parse_route_choice("speaker"), Some(VoiceRouteChoice::Speaker));
        assert_eq!(parse_route_choice("external"), None);
        assert_eq!(parse_route_choice(""), None);
    }
}
