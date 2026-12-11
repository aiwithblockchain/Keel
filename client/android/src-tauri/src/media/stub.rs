//! Non-Android stand-in so the shell crate keeps compiling and testing on the
//! host. Every operation fails closed: this build has no system picker.

use keel_contracts::error::CommandError;

use crate::error;

pub(super) fn unsupported<T>() -> Result<T, CommandError> {
    Err(error::internal())
}
