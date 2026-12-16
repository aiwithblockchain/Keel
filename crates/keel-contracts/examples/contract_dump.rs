use keel_contracts::{
    CONTRACT_VERSION, cache, commands, error::ALL_ERROR_CODES, events, messaging, report, settings,
    terms, ws,
};
use serde_json::json;

fn main() {
    let error_codes: Vec<_> = ALL_ERROR_CODES.iter().map(|code| code.as_str()).collect();
    let dump = json!({
        "contractVersion": CONTRACT_VERSION,
        "commands": commands::COMMANDS.as_slice(),
        "events": events::UI_EVENTS,
        "autoLockMinutes": settings::AUTO_LOCK_MINUTES_OPTIONS,
        "termsVersion": terms::TERMS_VERSION,
        "cacheCategories": cache::CACHE_CATEGORIES,
        "cacheCleanupIntervals": settings::CACHE_CLEANUP_INTERVALS,
        "reportCategories": report::REPORT_CATEGORIES,
        "errorCodes": error_codes,
        "bioInvalidatedCodes": [events::BioInvalidatedCode::KeyInvalidated.as_str()],
        "wsProtocolVersion": ws::WS_PROTOCOL_VERSION,
        "wsCloseCodes": ws::WS_CLOSE_CODES,
        "avatarPoolSize": messaging::AVATAR_POOL_SIZE,
    });
    println!(
        "{}",
        serde_json::to_string(&dump).expect("serialize contract dump")
    );
}
