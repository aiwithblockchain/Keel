fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        // The shell cdylib references C symbols implemented by Xcode target
        // sources (PushBridge.mm, StoreKitBridge.swift); the app resolves them
        // when the staticlib is linked, so the intermediate dylib must defer
        // them to dynamic lookup instead of failing the Rust build.
        println!("cargo:rustc-cdylib-link-arg=-Wl,-undefined,dynamic_lookup");
    }
    tauri_build::build()
}
