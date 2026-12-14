use std::path::PathBuf;

/// The production relay, read from its single definition in `src/core.rs`.
/// A build script cannot use crate constants, so the literal is extracted
/// from the source text; a missing or malformed line fails closed.
fn prod_messaging_base_url() -> String {
    let path = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is always set"),
    )
    .join("src/core.rs");
    let source = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    const PREFIX: &str = "const PROD_MESSAGING_BASE_URL: &str = \"";
    let value = source
        .lines()
        .find_map(|line| line.strip_prefix(PREFIX)?.strip_suffix("\";"))
        .unwrap_or_else(|| panic!("{} must declare {PREFIX}...\";", path.display()));
    assert!(
        value.starts_with("https://"),
        "PROD_MESSAGING_BASE_URL must be an https URL (got {value:?})"
    );
    value.to_string()
}

fn main() {
    println!("cargo:rerun-if-env-changed=KEEL_MESSAGING_BASE_URL");
    println!("cargo:rerun-if-changed=src/core.rs");
    // Both profiles must talk to the relay over TLS. Plain http is only an
    // explicit local override for debug builds (`adb reverse`), never a
    // default. The shell picks the value (scripts/build-android.sh) and the
    // kernel still validates it.
    let injected = std::env::var("KEEL_MESSAGING_BASE_URL").ok();
    let profile = std::env::var("PROFILE").unwrap_or_default();
    // Cargo only reports PROFILE="debug" for the dev profile and its
    // descendants; everything else is a distribution-shaped build. Do not use
    // DEBUG here: it only means "emit debug info" and `debug = 2` on release
    // would open the https relaxation and skip the production gate.
    let debug = profile == "debug";
    // A build script cannot use compile_error! (that would fail while
    // compiling this script itself, whatever the env); panicking fails the
    // build with this message instead.
    if let Some(base) = injected.as_deref() {
        if !debug {
            assert!(
                base.starts_with("https://"),
                "KEEL_MESSAGING_BASE_URL must start with https:// in non-debug builds (got {base:?})"
            );
        } else {
            // Same shape the script accepts: v4 loopback with a numeric port.
            let loopback = base.strip_prefix("http://127.0.0.1:").is_some_and(|port| {
                !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit())
            });
            assert!(
                base.starts_with("https://") || loopback,
                "KEEL_MESSAGING_BASE_URL must start with https:// (http://127.0.0.1:<port> \
                 with a numeric port is allowed only as an explicit local override in debug \
                 builds) (got {base:?})"
            );
        }
    }
    // Second gate, for a non-debug build made without the script: production
    // is the only valid target, with no escape switch. Everything handed out
    // (internal testers included) must be a release build on production.
    if !debug {
        let prod = prod_messaging_base_url();
        let effective = injected.as_deref().unwrap_or(&prod);
        assert!(
            effective == prod,
            "non-debug builds are distribution builds and must target production \
             ({prod}); got {effective:?}. Local debugging uses debug builds \
             (scripts/build-android.sh --profile debug)"
        );
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        // Android 15+ 的 16 KB 页要求；NDK r27 的 linker 默认仍是 4 KB 对齐。
        println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg=-Wl,-z,common-page-size=16384");
    }
    tauri_build::build()
}
