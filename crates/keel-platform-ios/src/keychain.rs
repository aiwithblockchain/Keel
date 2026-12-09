//! Keychain FFI for the biometric MWK item.
//!
//! The item is a generic password addressed by [`BIOMETRIC_KEYCHAIN_SERVICE`]
//! and [`BIOMETRIC_KEYCHAIN_ACCOUNT`], protected by an access control object
//! that requires the current biometric set. The MWK value is written and read
//! only here.
//!
//! [`BIOMETRIC_KEYCHAIN_SERVICE`]: crate::BIOMETRIC_KEYCHAIN_SERVICE
//! [`BIOMETRIC_KEYCHAIN_ACCOUNT`]: crate::BIOMETRIC_KEYCHAIN_ACCOUNT

use std::ffi::c_void;
use std::ptr;
use std::sync::Arc;

use core_foundation::base::{CFRelease, CFTypeRef, TCFType, kCFAllocatorDefault};
use core_foundation::boolean::{kCFBooleanFalse, kCFBooleanTrue};
use core_foundation::data::{CFData, CFDataRef};
use core_foundation::dictionary::CFMutableDictionary;
use core_foundation::error::CFErrorRef;
use core_foundation::string::{CFString, CFStringRef};
use keel_platform::{PlatformError, PlatformErrorCode};
use objc2_foundation::NSString;
use objc2_local_authentication::LAContext;
use security_framework_sys::access_control::{
    SecAccessControlCreateWithFlags, kSecAccessControlBiometryCurrentSet,
    kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
};
use security_framework_sys::base::errSecDuplicateItem;
use security_framework_sys::item::{
    kSecAttrAccessControl, kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
    kSecClassGenericPassword, kSecReturnAttributes, kSecReturnData, kSecUseAuthenticationContext,
    kSecUseAuthenticationUI, kSecValueData,
};
use security_framework_sys::keychain_item::{SecItemAdd, SecItemCopyMatching};
use zeroize::Zeroizing;

use crate::mapping::{
    AddAction, KeychainStatus, decide_add, map_keychain_failure, map_keychain_status, read_error,
};

/// Defines a safe accessor for an immutable Security.framework static.
macro_rules! cf_static {
    ($function:ident, $static:ident) => {
        /// Pointer to an immutable Security.framework object.
        fn $function() -> *const c_void {
            // SAFETY: Security.framework exports this object as an immutable
            // constant valid for the process lifetime; we never mutate or
            // release it.
            (unsafe { $static }).cast()
        }
    };
}

cf_static!(key_class, kSecClass);
cf_static!(key_class_generic_password, kSecClassGenericPassword);
cf_static!(key_attr_service, kSecAttrService);
cf_static!(key_attr_account, kSecAttrAccount);
cf_static!(key_attr_access_control, kSecAttrAccessControl);
cf_static!(key_attr_synchronizable, kSecAttrSynchronizable);
cf_static!(key_value_data, kSecValueData);
cf_static!(key_return_attributes, kSecReturnAttributes);
cf_static!(key_return_data, kSecReturnData);
cf_static!(key_use_authentication_context, kSecUseAuthenticationContext);
cf_static!(key_use_authentication_ui, kSecUseAuthenticationUI);
cf_static!(boolean_false, kCFBooleanFalse);
cf_static!(boolean_true, kCFBooleanTrue);

// `kSecUseAuthenticationUIFail` is exported by Security.framework but not bound
// by `security-framework-sys`; declaring the symbol keeps us from depending on
// the constant's opaque string value.
unsafe extern "C" {
    static kSecUseAuthenticationUIFail: CFStringRef;
}

/// Value for `kSecUseAuthenticationUI` that makes a query fail with
/// `errSecInteractionNotAllowed` instead of presenting authentication UI.
fn key_use_authentication_ui_fail() -> *const c_void {
    // SAFETY: Security.framework exports this object as an immutable constant
    // valid for the process lifetime; we never mutate or release it.
    unsafe { kSecUseAuthenticationUIFail.cast() }
}

/// Builds the class + service + account portion shared by every query.
///
/// The returned `CFString`s are kept alive by the caller's binding; the
/// dictionary also retains them.
fn base_query(
    service: &str,
    account: &str,
) -> (
    CFMutableDictionary<*const c_void, *const c_void>,
    CFString,
    CFString,
) {
    let service_string = CFString::new(service);
    let account_string = CFString::new(account);
    let mut query: CFMutableDictionary<*const c_void, *const c_void> = CFMutableDictionary::new();
    query.add(&key_class(), &key_class_generic_password());
    query.add(
        &key_attr_service(),
        &(service_string.as_concrete_TypeRef() as *const c_void),
    );
    query.add(
        &key_attr_account(),
        &(account_string.as_concrete_TypeRef() as *const c_void),
    );
    (query, service_string, account_string)
}

/// Outcome of the no-prompt existence probe.
enum Probe {
    /// The item is present (its attributes were readable).
    Exists,
    /// The account is free.
    Missing,
    /// The item may exist but cannot be assessed now (for example locked).
    Unassessable,
}

/// Probes the item without presenting any UI.
///
/// Only `kSecReturnAttributes` is requested, so no protected data is read, and
/// `kSecUseAuthenticationUIFail` makes the call fail with
/// `errSecInteractionNotAllowed` rather than prompting when authentication
/// would be required. A probe therefore never shows system UI and never
/// modifies the item.
fn probe_item(service: &str, account: &str) -> Result<Probe, PlatformError> {
    let (mut query, _service, _account) = base_query(service, account);
    query.add(&key_return_attributes(), &boolean_true());
    query.add(
        &key_use_authentication_ui(),
        &key_use_authentication_ui_fail(),
    );

    let mut result: CFTypeRef = ptr::null();
    // SAFETY: `query` is a live CFDictionary built above; `result` receives a
    // +1 object on success, which is released below.
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    match map_keychain_status(status) {
        KeychainStatus::Success => {
            if !result.is_null() {
                // SAFETY: success returns an object owned by the caller.
                unsafe { CFRelease(result) };
            }
            Ok(Probe::Exists)
        }
        KeychainStatus::ItemNotFound => Ok(Probe::Missing),
        KeychainStatus::InteractionNotAllowed => Ok(Probe::Unassessable),
        // Any other probe failure means the item cannot be assessed now. Report
        // it as unavailable and leave the item untouched; only an explicit
        // not-found invalidates the credential.
        KeychainStatus::Other => Err(PlatformError::new(map_keychain_failure(
            status,
            PlatformErrorCode::StrongUnavailable,
        ))),
    }
}

/// Reads the MWK with a single `SecItemCopyMatching`.
///
/// The query carries a fresh `LAContext` that was never evaluated.
/// Security.framework starts the authentication on it during the read
/// (SecItem.h: "If the specified context has not been previously
/// authenticated, the new authentication will be started on this context…"),
/// so the flow shows exactly one biometric prompt. No
/// `kSecUseAuthenticationUI` is set, so the system is free to present its UI.
/// The empty fallback title hides the "Use Password…" button, and
/// `localizedReason` is what the keychain-triggered prompt displays.
///
/// Security.framework maps its outcome through [`read_error`]: a user cancel
/// stays a cancel, a missing or unauthenticatable credential is invalidated,
/// and an item that cannot be authenticated right now is unavailable.
///
/// The app never evaluates the context, so it holds no handle that could
/// dismiss the prompt; only the user can cancel (reported as
/// `errSecUserCanceled`). The runner's deadline bounds how long the command
/// waits, not how long the prompt stays up.
///
/// The `biometryCurrentSet` ACL cannot fall back to the device passcode, so
/// the system prompt offers biometrics only.
///
/// KNOWN LIMITATION: the `CFData` returned by Security.framework owns one
/// plaintext copy of the MWK that cannot be wiped before it is released; only
/// the intermediate `Vec` returned here is zeroized.
pub(super) fn copy_item(
    service: &str,
    account: &str,
    reason: &str,
) -> Result<Zeroizing<Vec<u8>>, PlatformError> {
    let (mut query, _service, _account) = base_query(service, account);

    // SAFETY: `LAContext::new` returns a valid retained Objective-C object;
    // the property setters copy the strings they are given.
    let context = unsafe {
        let context = LAContext::new();
        let no_fallback = NSString::from_str("");
        context.setLocalizedFallbackTitle(Some(&no_fallback));
        let localized_reason = NSString::from_str(reason);
        context.setLocalizedReason(&localized_reason);
        context
    };

    query.add(&key_return_data(), &boolean_true());
    query.add(
        &key_use_authentication_context(),
        &(&*context as *const LAContext as *const c_void),
    );

    let mut result: CFTypeRef = ptr::null();
    // SAFETY: `query` is live, the context outlives the call, and on success
    // the result is a +1 CFData released by `wrap_under_create_rule`.
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    if let Some(code) = read_error(status) {
        return Err(PlatformError::new(code));
    }
    if result.is_null() {
        return Err(PlatformError::new(PlatformErrorCode::Internal));
    }
    // SAFETY: success returns a +1 object of the type promised by the
    // kSecReturnData query.
    let data = unsafe { CFData::wrap_under_create_rule(result as CFDataRef) };
    Ok(Zeroizing::new(data.bytes().to_vec()))
}

/// Adds the MWK item with a `biometryCurrentSet` ACL.
///
/// Returns whether this call created the item. When `replace_existing` is true
/// and the account is already occupied, the existing item is left untouched and
/// `false` is returned.
///
/// This is safe by design: within one vault's lifetime the MWK never changes, so
/// the item under this account already holds the correct key. Deleting and
/// re-adding would rotate the credential and invalidate the wrap persisted in the
/// vault before the new blob is durable, which the frozen B1 contract forbids
/// (`docs/tech/b1-biometric-kernel.md` §3.1). Do not turn this back into a
/// delete-then-add.
pub(super) fn add_item(
    service: &str,
    account: &str,
    mwk: Zeroizing<Vec<u8>>,
    replace_existing: bool,
) -> Result<bool, PlatformError> {
    let service_string = CFString::new(service);
    let account_string = CFString::new(account);
    // The CFData references the zeroizing buffer through a no-copy allocator,
    // so no second plaintext copy is made. Security.framework drops the buffer
    // (and the `Zeroizing` wipes it) when it releases the data.
    let data = CFData::from_arc(Arc::new(mwk));

    let mut access_error: CFErrorRef = ptr::null_mut();
    // SAFETY: the protection class and flags are Security.framework constants;
    // the returned access control object is released at the end of the
    // function, after the dictionary has retained it.
    let access = unsafe {
        SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly as CFTypeRef,
            kSecAccessControlBiometryCurrentSet,
            &mut access_error,
        )
    };
    if access.is_null() {
        // SAFETY: a non-null CFError is owned by the caller.
        unsafe {
            if !access_error.is_null() {
                CFRelease(access_error as CFTypeRef);
            }
        }
        return Err(PlatformError::new(PlatformErrorCode::Internal));
    }

    let mut attributes: CFMutableDictionary<*const c_void, *const c_void> =
        CFMutableDictionary::new();
    attributes.add(&key_class(), &key_class_generic_password());
    attributes.add(
        &key_attr_service(),
        &(service_string.as_concrete_TypeRef() as *const c_void),
    );
    attributes.add(
        &key_attr_account(),
        &(account_string.as_concrete_TypeRef() as *const c_void),
    );
    attributes.add(
        &key_value_data(),
        &(data.as_concrete_TypeRef() as *const c_void),
    );
    attributes.add(&key_attr_access_control(), &(access as *const c_void));
    // Explicitly never synchronize the MWK through iCloud Keychain.
    attributes.add(&key_attr_synchronizable(), &boolean_false());

    // SAFETY: `attributes` is a live dictionary and the result pointer is
    // intentionally unused (the caller does not need the item reference).
    let mut status = unsafe { SecItemAdd(attributes.as_concrete_TypeRef(), ptr::null_mut()) };

    if status == errSecDuplicateItem {
        // Confirm the item really exists before deciding: an invalidated
        // `biometryCurrentSet` credential can disappear from the account
        // between the failed add and this probe.
        let exists = match probe_item(service, account) {
            Ok(Probe::Exists) | Ok(Probe::Unassessable) => true,
            Ok(Probe::Missing) => false,
            Err(error) => {
                // SAFETY: created with the create rule above.
                unsafe { CFRelease(access as CFTypeRef) };
                return Err(error);
            }
        };
        match decide_add(exists, replace_existing) {
            AddAction::Skip => {
                // The existing item stays exactly as it is: no delete, no write.
                // SAFETY: created with the create rule above.
                unsafe { CFRelease(access as CFTypeRef) };
                return Ok(false);
            }
            AddAction::Create => {
                // The account is free again (or carried no wrap worth
                // protecting): retry the add without deleting anything.
                // SAFETY: same dictionary as above.
                status = unsafe { SecItemAdd(attributes.as_concrete_TypeRef(), ptr::null_mut()) };
            }
        }
    }

    // SAFETY: the access control object was created with the create rule and
    // the dictionary retained it when it was added above.
    unsafe { CFRelease(access as CFTypeRef) };

    match map_keychain_status(status) {
        KeychainStatus::Success => Ok(true),
        KeychainStatus::InteractionNotAllowed => {
            Err(PlatformError::new(PlatformErrorCode::StrongUnavailable))
        }
        // Anything else (including a duplicate on the retry) fails closed.
        _ => Err(PlatformError::new(PlatformErrorCode::Internal)),
    }
}

/// Deletes the biometric item. A missing item counts as success.
pub(super) fn delete_item(service: &str, account: &str) -> Result<(), PlatformError> {
    match security_framework::passwords::delete_generic_password(service, account) {
        Ok(()) => Ok(()),
        // Deleting an item that does not exist is a successful delete.
        Err(error) if crate::is_item_not_found(error.code()) => Ok(()),
        Err(_) => Err(PlatformError::new(PlatformErrorCode::Internal)),
    }
}
