//! Refresh-token storage for the iOS shell.
//!
//! The product target keeps the refresh token in the Keychain
//! (`kSecClassGenericPassword`, accessible after first unlock, this device
//! only) so it survives locks and restarts but never migrates or syncs. Host
//! builds only run the static gates and never log in, so they keep the
//! in-memory store.

use std::sync::Arc;

use keel_session::messaging::tokens::RefreshTokenStore;

pub(crate) fn refresh_token_store() -> Arc<dyn RefreshTokenStore> {
    #[cfg(target_os = "ios")]
    {
        Arc::new(imp::KeychainRefreshTokenStore::new())
    }
    #[cfg(not(target_os = "ios"))]
    {
        use keel_session::messaging::tokens::MemoryTokenStore;

        Arc::new(MemoryTokenStore::new())
    }
}

#[cfg(any(target_os = "ios", target_os = "macos"))]
// The module is compiled on macOS only so the host static gates type-check the
// Keychain FFI; the product target is the one that constructs it.
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
mod imp {
    use std::ptr;

    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::data::{CFData, CFDataRef};
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::{CFString, CFStringRef};
    use keel_session::messaging::tokens::{RefreshTokenStore, TokenError};
    use security_framework::access_control::{ProtectionMode, SecAccessControl};
    use security_framework_sys::base::errSecItemNotFound;
    use security_framework_sys::item::{
        kSecAttrAccessControl, kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
        kSecClassGenericPassword, kSecReturnData, kSecValueData,
    };
    use security_framework_sys::keychain_item::{
        SecItemAdd, SecItemCopyMatching, SecItemDelete, SecItemUpdate,
    };
    use zeroize::Zeroizing;

    const SERVICE: &str = "com.huaxia.keel.refresh";
    const ACCOUNT: &str = "messaging-refresh-token";

    /// Keychain-backed refresh-token store. Every failure maps to
    /// [`TokenError::Storage`]; the kernel turns that into `INTERNAL` and never
    /// degrades to an in-memory store, so a storage fault cannot silently sign
    /// the user out.
    ///
    /// Compiled on macOS too so the host static gates type-check the FFI; only
    /// the iOS target constructs it.
    pub(crate) struct KeychainRefreshTokenStore;

    impl KeychainRefreshTokenStore {
        pub(crate) fn new() -> Self {
            Self
        }
    }

    impl RefreshTokenStore for KeychainRefreshTokenStore {
        fn load(&self) -> Result<Option<Zeroizing<String>>, TokenError> {
            let Some(bytes) = read().map_err(|()| TokenError::Storage)? else {
                return Ok(None);
            };
            let bytes = Zeroizing::new(bytes);
            let token = std::str::from_utf8(&bytes).map_err(|_| TokenError::Storage)?;
            Ok(Some(Zeroizing::new(token.to_owned())))
        }

        fn store(&self, token: &str) -> Result<(), TokenError> {
            write(token.as_bytes()).map_err(|()| TokenError::Storage)
        }

        fn clear(&self) -> Result<(), TokenError> {
            delete().map_err(|()| TokenError::Storage)
        }
    }

    fn cf_string(reference: CFStringRef) -> CFString {
        // SAFETY: the argument is a framework-provided immutable CFString
        // constant; wrapping under the get rule does not take ownership.
        unsafe { CFString::wrap_under_get_rule(reference) }
    }

    /// Reads a framework-provided `CFString` constant. Reading an `extern
    /// static` is unsafe on its own; the macro keeps call sites readable.
    macro_rules! cf {
        ($constant:ident) => {
            // SAFETY: framework-provided immutable CFString constant.
            unsafe { cf_string($constant) }
        };
    }

    /// Identity of the single refresh-token item. Kept out of the update
    /// attributes so `SecItemUpdate` can match it.
    fn identity() -> Vec<(CFString, CFType)> {
        vec![
            (
                cf!(kSecClass),
                // SAFETY: framework-provided immutable CFString constant.
                unsafe { CFString::wrap_under_get_rule(kSecClassGenericPassword) }.into_CFType(),
            ),
            (cf!(kSecAttrService), CFString::from(SERVICE).into_CFType()),
            (cf!(kSecAttrAccount), CFString::from(ACCOUNT).into_CFType()),
            // Pinned to the non-synchronized store so lookups can never match
            // an iCloud Keychain copy.
            (
                cf!(kSecAttrSynchronizable),
                CFBoolean::from(false).into_CFType(),
            ),
        ]
    }

    fn read() -> Result<Option<Vec<u8>>, ()> {
        let mut query = identity();
        query.push((cf!(kSecReturnData), CFBoolean::from(true).into_CFType()));
        let query = CFDictionary::from_CFType_pairs(&query);
        let mut result: CFTypeRef = ptr::null();
        // SAFETY: `query` is a valid dictionary for the duration of the call;
        // `result` points at writable storage. A success returns a +1 object.
        let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
        if status == errSecItemNotFound {
            return Ok(None);
        }
        if status != 0 {
            return Err(());
        }
        if result.is_null() {
            return Ok(None);
        }
        // SAFETY: `result` is the CFData copy owned by us after a zero status;
        // wrapping under the create rule releases it exactly once.
        let data = unsafe { CFData::wrap_under_create_rule(result as CFDataRef) };
        Ok(Some(data.bytes().to_vec()))
    }

    fn write(token: &[u8]) -> Result<(), ()> {
        let mut attributes: Vec<(CFString, CFType)> =
            vec![(cf!(kSecValueData), CFData::from_buffer(token).into_CFType())];
        let query = identity();
        let query = CFDictionary::from_CFType_pairs(&query);
        let update = CFDictionary::from_CFType_pairs(&attributes);
        // SAFETY: both dictionaries are valid for the duration of the call.
        let status =
            unsafe { SecItemUpdate(query.as_concrete_TypeRef(), update.as_concrete_TypeRef()) };
        if status == 0 {
            return Ok(());
        }
        if status != errSecItemNotFound {
            return Err(());
        }

        // No existing item: add one with the protection class in the same
        // request. `AccessibleAfterFirstUnlockThisDeviceOnly` keeps the token
        // readable across locks (the network gate stays closed) and out of
        // iCloud/device migration.
        let access = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleAfterFirstUnlockThisDeviceOnly),
            0,
        )
        .map_err(|_| ())?;
        attributes.push((cf!(kSecAttrAccessControl), access.into_CFType()));
        let mut add = identity();
        add.extend(attributes);
        let add = CFDictionary::from_CFType_pairs(&add);
        // SAFETY: `add` is a valid dictionary; no result object is requested.
        let status = unsafe { SecItemAdd(add.as_concrete_TypeRef(), ptr::null_mut()) };
        if status == 0 {
            Ok(())
        } else {
            Err(())
        }
    }

    fn delete() -> Result<(), ()> {
        let query = CFDictionary::from_CFType_pairs(&identity());
        // SAFETY: `query` is a valid dictionary for the duration of the call.
        let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
        if status == 0 || status == errSecItemNotFound {
            Ok(())
        } else {
            Err(())
        }
    }
}
