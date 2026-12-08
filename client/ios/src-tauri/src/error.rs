use keel_contracts::error::{CommandError, ErrorCode};

pub fn internal() -> CommandError {
    CommandError::new(ErrorCode::Internal)
}

pub fn invalid_input() -> CommandError {
    CommandError::new(ErrorCode::InvalidInput)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_internal_and_invalid_input() {
        assert_eq!(internal().code, ErrorCode::Internal);
        assert_eq!(invalid_input().code, ErrorCode::InvalidInput);
        assert!(internal().message.is_none());
        assert!(invalid_input().retry_after_ms.is_none());
    }
}
