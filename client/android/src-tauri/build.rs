fn main() {
    println!("cargo:rerun-if-env-changed=KEEL_MESSAGING_BASE_URL");
    // Release builds must talk to the relay over TLS; the shell picks the
    // value (scripts/build-android.sh) and the kernel still validates it.
    // A build script cannot use compile_error! (that would fail while
    // compiling this script itself, whatever the env); panicking fails the
    // build with this message instead.
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        if let Ok(base) = std::env::var("KEEL_MESSAGING_BASE_URL") {
            assert!(
                base.starts_with("https://"),
                "KEEL_MESSAGING_BASE_URL must start with https:// in release builds (got {base:?})"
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
