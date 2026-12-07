/// Controls whether the OS can capture this app's screen.
///
/// Must return quickly. Platforms without a capture guard should no-op.
pub trait SecureScreen: Send + Sync {
    fn set_secure(&self, secure: bool);
}
