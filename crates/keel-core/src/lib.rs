//! Keel shared core.

pub mod error;

pub use error::CoreError;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crate_is_wired() {
        assert_eq!(env!("CARGO_PKG_NAME"), "keel-core");
        assert_eq!(CoreError::Locked.to_string(), "locked");
        fn assert_error<T: std::error::Error>() {}
        assert_error::<CoreError>();
    }
}
