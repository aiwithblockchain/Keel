fn main() {
    println!("cargo:rerun-if-env-changed=KEEL_MESSAGING_BASE_URL");
    // Both profiles must talk to the relay over TLS. Plain http is only an
    // explicit local override for debug builds (`adb reverse`), never a
    // default. The shell picks the value (scripts/build-android.sh) and the
    // kernel still validates it.
    // A build script cannot use compile_error! (that would fail while
    // compiling this script itself, whatever the env); panicking fails the
    // build with this message instead.
    if let Ok(base) = std::env::var("KEEL_MESSAGING_BASE_URL") {
        if std::env::var("PROFILE").as_deref() == Ok("release") {
            assert!(
                base.starts_with("https://"),
                "KEEL_MESSAGING_BASE_URL must start with https:// in release builds (got {base:?})"
            );
        } else {
            // Same shape the script accepts: v4 loopback with a numeric port.
            let loopback = base
                .strip_prefix("http://127.0.0.1:")
                .is_some_and(|port| {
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
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        // Android 15+ 的 16 KB 页要求；NDK r27 的 linker 默认仍是 4 KB 对齐。
        println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg=-Wl,-z,common-page-size=16384");
    }
    tauri_build::build()
}
