//! In-app photo picker library access.
//!
//! The shared UI renders the "Recents" sheet; this module lists the system
//! photo library (albums, paged photos, cached thumbnails), builds larger
//! preview copies and copies selected originals into `drafts/` in selection
//! order. iOS uses the Photos framework through the Objective-C runtime (the
//! same runtime bridge approach as `phpicker.rs` and `image_save.rs`), so no
//! new crate bindings are needed. The first call prompts for read access; a
//! refusal maps to `FORBIDDEN` so the picker can point at system settings.

#[cfg(target_os = "ios")]
mod imp {
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::rc::Rc;
    use std::sync::mpsc;
    use std::time::Duration;

    use block2::RcBlock;
    use keel_contracts::error::CommandError;
    use keel_session::StorageGate;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;
    use objc2_core_foundation::CGSize;
    use objc2_foundation::{NSArray, NSData, NSDate, NSString};
    use objc2_ui_kit::UIImage;

    use super::super::{
        adopt_staged, LibraryAlbum, LibraryItem, PickedImage,
    };
    use crate::error;

    /// `PHAccessLevelReadWrite` (iOS 14+).
    const ACCESS_READ_WRITE: isize = 2;
    const AUTH_NOT_DETERMINED: isize = 0;
    const AUTH_DENIED: isize = 2;
    const AUTH_AUTHORIZED: isize = 3;
    const AUTH_LIMITED: isize = 4;

    /// `PHAssetMediaTypeImage`.
    const MEDIA_TYPE_IMAGE: isize = 1;
    /// `PHAssetCollectionTypeAlbum` / `PHAssetCollectionSubtypeAny`.
    const COLLECTION_TYPE_ALBUM: isize = 1;
    const COLLECTION_SUBTYPE_ANY: isize = 2;
    /// `PHImageContentModeAspectFill` / `PHImageContentModeAspectFit`.
    const CONTENT_MODE_ASPECT_FILL: isize = 1;
    const CONTENT_MODE_ASPECT_FIT: isize = 0;
    /// `PHImageRequestOptionsDeliveryModeHighQualityFormat`.
    const DELIVERY_HIGH_QUALITY: isize = 1;
    /// `PHImageRequestOptionsResizeModeFast`.
    const RESIZE_FAST: isize = 1;
    /// `PHImageRequestOptionsVersionCurrent`.
    const VERSION_CURRENT: isize = 0;

    const THUMB_EDGE: f64 = 360.0;
    const PREVIEW_EDGE: f64 = 1280.0;
    const AUTH_TIMEOUT: Duration = Duration::from_secs(120);

    // ---- authorization ----------------------------------------------------

    fn authorization_status() -> isize {
        let Some(class) = AnyClass::get(c"PHPhotoLibrary") else {
            return AUTH_DENIED;
        };
        // SAFETY: the class and selector exist on iOS 14+ (deployment target
        // 15.0); the argument is the documented NSInteger enum value.
        unsafe { msg_send![class, authorizationStatusForAccessLevel: ACCESS_READ_WRITE] }
    }

    fn request_authorization() -> isize {
        let (tx, rx) = mpsc::channel();
        let block = RcBlock::new(move |status: isize| {
            let _ = tx.send(status);
        });
        // SAFETY: the block is a live `void (^)(PHAuthorizationStatus)` and
        // Photos retains it until the handler fires.
        unsafe {
            let Some(class) = AnyClass::get(c"PHPhotoLibrary") else {
                return AUTH_DENIED;
            };
            let _: () = msg_send![
                class,
                requestAuthorizationForAccessLevel: ACCESS_READ_WRITE,
                handler: &*block
            ];
        }
        rx.recv_timeout(AUTH_TIMEOUT).unwrap_or(AUTH_DENIED)
    }

    fn ensure_authorized() -> Result<(), CommandError> {
        match authorization_status() {
            AUTH_AUTHORIZED | AUTH_LIMITED => Ok(()),
            AUTH_NOT_DETERMINED => match request_authorization() {
                AUTH_AUTHORIZED | AUTH_LIMITED => Ok(()),
                _ => Err(error::forbidden()),
            },
            _ => Err(error::forbidden()),
        }
    }

    // ---- fetch helpers ----------------------------------------------------

    fn fetch_options(predicate: Option<&str>) -> Result<Retained<AnyObject>, CommandError> {
        // SAFETY: PHFetchOptions/NSSortDescriptor/NSPredicate are Foundation
        // and Photos classes present on every supported iOS version.
        unsafe {
            let options_cls = AnyClass::get(c"PHFetchOptions").ok_or_else(error::internal)?;
            let options: Retained<AnyObject> = msg_send![options_cls, new];
            let descriptor_cls =
                AnyClass::get(c"NSSortDescriptor").ok_or_else(error::internal)?;
            let key = NSString::from_str("creationDate");
            let descriptor: Option<Retained<AnyObject>> = msg_send![
                descriptor_cls,
                sortDescriptorWithKey: &*key,
                ascending: false
            ];
            let descriptor = descriptor.ok_or_else(error::internal)?;
            let descriptors = NSArray::<AnyObject>::from_retained_slice(&[descriptor]);
            let _: () = msg_send![&*options, setSortDescriptors: &*descriptors];
            if let Some(format_text) = predicate {
                let predicate_cls =
                    AnyClass::get(c"NSPredicate").ok_or_else(error::internal)?;
                let format = NSString::from_str(format_text);
                let predicate: Option<Retained<AnyObject>> =
                    msg_send![predicate_cls, predicateWithFormat: &*format];
                let predicate = predicate.ok_or_else(error::internal)?;
                let _: () = msg_send![&*options, setPredicate: &*predicate];
            }
            Ok(options)
        }
    }

    fn fetch_all_images() -> Result<Retained<AnyObject>, CommandError> {
        let options = fetch_options(None)?;
        // SAFETY: PHAsset's fetch class method returns a PHFetchResult.
        unsafe {
            let asset_cls = AnyClass::get(c"PHAsset").ok_or_else(error::internal)?;
            let result: Option<Retained<AnyObject>> = msg_send![
                asset_cls,
                fetchAssetsWithMediaType: MEDIA_TYPE_IMAGE,
                options: &*options
            ];
            result.ok_or_else(error::internal)
        }
    }

    fn fetch_album_assets(album_id: &str) -> Result<Retained<AnyObject>, CommandError> {
        // SAFETY: documented PHAssetCollection/PHAsset fetch selectors; the
        // collection id comes from our own albums listing.
        unsafe {
            let collection_cls =
                AnyClass::get(c"PHAssetCollection").ok_or_else(error::internal)?;
            let id = NSString::from_str(album_id);
            let ids = NSArray::<NSString>::from_slice(&[&*id]);
            let collections: Option<Retained<AnyObject>> = msg_send![
                collection_cls,
                fetchAssetCollectionsWithLocalIdentifiers: &*ids,
                options: None::<&AnyObject>
            ];
            let collections = collections.ok_or_else(error::internal)?;
            let count: usize = msg_send![&*collections, count];
            if count == 0 {
                return Err(error::invalid_input());
            }
            let collection: Option<Retained<AnyObject>> =
                msg_send![&*collections, firstObject];
            let collection = collection.ok_or_else(error::internal)?;
            let options = fetch_options(Some("mediaType == 1"))?;
            let asset_cls = AnyClass::get(c"PHAsset").ok_or_else(error::internal)?;
            let result: Option<Retained<AnyObject>> = msg_send![
                asset_cls,
                fetchAssetsInAssetCollection: &*collection,
                options: &*options
            ];
            result.ok_or_else(error::internal)
        }
    }

    fn fetch_assets_by_ids(
        ids: &[String],
    ) -> Result<HashMap<String, Retained<AnyObject>>, CommandError> {
        // SAFETY: documented PHAsset fetch selector; the NSString array is
        // live for the call.
        unsafe {
            let asset_cls = AnyClass::get(c"PHAsset").ok_or_else(error::internal)?;
            let strings: Vec<Retained<NSString>> =
                ids.iter().map(|id| NSString::from_str(id)).collect();
            let refs: Vec<&NSString> = strings.iter().map(|s| &**s).collect();
            let array = NSArray::<NSString>::from_slice(&refs);
            let options = fetch_options(None)?;
            let result: Option<Retained<AnyObject>> = msg_send![
                asset_cls,
                fetchAssetsWithLocalIdentifiers: &*array,
                options: &*options
            ];
            let result = result.ok_or_else(error::internal)?;
            let count: usize = msg_send![&*result, count];
            let mut map = HashMap::new();
            for index in 0..count {
                let Some(asset) = result_at(&result, index) else {
                    continue;
                };
                if let Some((id, _, _, _)) = asset_info(&asset) {
                    map.insert(id, asset);
                }
            }
            Ok(map)
        }
    }

    fn result_at(result: &AnyObject, index: usize) -> Option<Retained<AnyObject>> {
        // SAFETY: PHFetchResult's objectAtIndex: returns an autoreleased object.
        unsafe { msg_send![result, objectAtIndex: index] }
    }

    fn asset_info(asset: &AnyObject) -> Option<(String, u32, u32, u64)> {
        // SAFETY: PHAsset exposes these read-only properties.
        unsafe {
            let id: Option<Retained<NSString>> = msg_send![asset, localIdentifier];
            let id = id?.to_string();
            let width: usize = msg_send![asset, pixelWidth];
            let height: usize = msg_send![asset, pixelHeight];
            let date: Option<Retained<NSDate>> = msg_send![asset, creationDate];
            let taken_at = date
                .map(|date| {
                    let interval: f64 = msg_send![&*date, timeIntervalSince1970];
                    if interval.is_finite() && interval > 0.0 {
                        interval as u64
                    } else {
                        0
                    }
                })
                .unwrap_or(0);
            Some((id, width as u32, height as u32, taken_at))
        }
    }

    fn original_filename(asset: &AnyObject) -> Option<String> {
        // SAFETY: PHAssetResource returns the original file's metadata; only
        // the display name is read.
        unsafe {
            let cls = AnyClass::get(c"PHAssetResource")?;
            let resources: Option<Retained<AnyObject>> =
                msg_send![cls, assetResourcesForAsset: asset];
            let resources = resources?;
            let count: usize = msg_send![&*resources, count];
            if count == 0 {
                return None;
            }
            let resource: Option<Retained<AnyObject>> =
                msg_send![&*resources, objectAtIndex: 0usize];
            let resource = resource?;
            let name: Option<Retained<NSString>> = msg_send![&*resource, originalFilename];
            name.map(|name| name.to_string())
        }
    }

    // ---- image requests ---------------------------------------------------

    fn request_image(
        asset: &AnyObject,
        target_edge: f64,
        content_mode: isize,
    ) -> Option<Retained<UIImage>> {
        // SAFETY: PHImageManager's documented synchronous request; the
        // result handler runs before the call returns on this thread.
        unsafe {
            let manager_cls = AnyClass::get(c"PHImageManager")?;
            let manager: Retained<AnyObject> = msg_send![manager_cls, defaultManager];
            let options_cls = AnyClass::get(c"PHImageRequestOptions")?;
            let options: Retained<AnyObject> = msg_send![options_cls, new];
            let _: () = msg_send![&*options, setSynchronous: true];
            let _: () = msg_send![&*options, setDeliveryMode: DELIVERY_HIGH_QUALITY];
            let _: () = msg_send![&*options, setResizeMode: RESIZE_FAST];
            let _: () = msg_send![&*options, setNetworkAccessAllowed: true];
            let slot: Rc<RefCell<Option<Retained<UIImage>>>> = Rc::new(RefCell::new(None));
            let captured = Rc::clone(&slot);
            let block = RcBlock::new(move |image: *mut UIImage, _info: *mut AnyObject| {
                if let Some(image) = image.as_ref() {
                    if let Some(retained) =
                        Retained::retain(image as *const UIImage as *mut UIImage)
                    {
                        *captured.borrow_mut() = Some(retained);
                    }
                }
            });
            let _: () = msg_send![
                &*manager,
                requestImageForAsset: asset,
                targetSize: CGSize::new(target_edge, target_edge),
                contentMode: content_mode,
                options: &*options,
                resultHandler: &*block
            ];
            let image = slot.borrow_mut().take();
            image
        }
    }

    fn request_original_bytes(asset: &AnyObject) -> Option<Vec<u8>> {
        // SAFETY: documented synchronous data request; the handler receives
        // the original representation bytes (HEIC/JPEG/PNG) and copies them.
        unsafe {
            let manager_cls = AnyClass::get(c"PHImageManager")?;
            let manager: Retained<AnyObject> = msg_send![manager_cls, defaultManager];
            let options_cls = AnyClass::get(c"PHImageRequestOptions")?;
            let options: Retained<AnyObject> = msg_send![options_cls, new];
            let _: () = msg_send![&*options, setSynchronous: true];
            let _: () = msg_send![&*options, setDeliveryMode: DELIVERY_HIGH_QUALITY];
            let _: () = msg_send![&*options, setNetworkAccessAllowed: true];
            let _: () = msg_send![&*options, setVersion: VERSION_CURRENT];
            let slot: Rc<RefCell<Option<Vec<u8>>>> = Rc::new(RefCell::new(None));
            let captured = Rc::clone(&slot);
            let block = RcBlock::new(
                move |data: *mut NSData,
                      _uti: *mut NSString,
                      _orientation: isize,
                      _info: *mut AnyObject| {
                    if let Some(data) = data.as_ref() {
                        let bytes = data.to_vec();
                        if !bytes.is_empty() {
                            *captured.borrow_mut() = Some(bytes);
                        }
                    }
                },
            );
            let _: () = msg_send![
                &*manager,
                requestImageDataAndOrientationForAsset: asset,
                options: &*options,
                resultHandler: &*block
            ];
            let bytes = slot.borrow_mut().take();
            bytes
        }
    }

    // ---- cached files -----------------------------------------------------

    fn cache_path(dir: &Path, prefix: &str, id: &str) -> PathBuf {
        dir.join(format!("{prefix}-{}.jpg", super::super::library_key(id)))
    }

    fn ensure_thumbnail(
        data_dir: &Path,
        gate: &StorageGate,
        asset: &AnyObject,
        id: &str,
    ) -> Option<String> {
        let dir = super::super::library_thumbs_dir(data_dir);
        let target = cache_path(&dir, "thumb", id);
        if target.is_file() {
            return Some(target.to_string_lossy().into_owned());
        }
        let image = request_image(asset, THUMB_EDGE, CONTENT_MODE_ASPECT_FILL)?;
        let written = adopt_staged(gate, &dir, &target, |staged| {
            super::super::ios::write_jpeg(&image, staged, Some(THUMB_EDGE as u32), 0.8).map(|_| ())
        });
        if written.is_err() {
            let _ = std::fs::remove_file(&target);
            return None;
        }
        if super::super::ios::protect_file(&target).is_err() {
            let _ = std::fs::remove_file(&target);
            return None;
        }
        Some(target.to_string_lossy().into_owned())
    }

    fn stage_picked(
        bytes: Vec<u8>,
        filename: Option<String>,
        drafts: &Path,
        gate: &StorageGate,
    ) -> Result<super::super::ios::Drafted, CommandError> {
        let format = super::super::sniff(&bytes);
        let extension = match format {
            Some(format) => format.extension().to_owned(),
            None => filename
                .as_deref()
                .and_then(|name| Path::new(name).extension())
                .and_then(|extension| extension.to_str())
                .filter(|extension| {
                    !extension.is_empty()
                        && extension.len() <= 8
                        && extension.chars().all(|c| c.is_ascii_alphanumeric())
                })
                .map(|extension| extension.to_ascii_lowercase())
                .unwrap_or_else(|| "img".to_owned()),
        };
        let target = super::super::unique_path(drafts, "pick", &extension);
        adopt_staged(gate, drafts, &target, |staged| {
            std::fs::write(staged, &bytes).map_err(|_| error::internal())
        })?;
        if let Err(failure) = super::super::ios::protect_file(&target) {
            let _ = std::fs::remove_file(&target);
            return Err(failure);
        }
        Ok(super::super::ios::Drafted {
            path: target,
            format,
            filename,
        })
    }

    // ---- public operations ------------------------------------------------

    pub(in super::super) fn albums(
        _data_dir: &Path,
        _gate: &StorageGate,
    ) -> Result<Vec<LibraryAlbum>, CommandError> {
        ensure_authorized()?;
        // SAFETY: documented PHAssetCollection fetch; options nil uses defaults.
        unsafe {
            let cls = AnyClass::get(c"PHAssetCollection").ok_or_else(error::internal)?;
            let result: Option<Retained<AnyObject>> = msg_send![
                cls,
                fetchAssetCollectionsWithType: COLLECTION_TYPE_ALBUM,
                subtype: COLLECTION_SUBTYPE_ANY,
                options: None::<&AnyObject>
            ];
            let result = result.ok_or_else(error::internal)?;
            let count: usize = msg_send![&*result, count];
            let mut albums = Vec::new();
            for index in 0..count {
                let Some(collection) = result_at(&result, index) else {
                    continue;
                };
                let id: Option<Retained<NSString>> = msg_send![&*collection, localIdentifier];
                let title: Option<Retained<NSString>> = msg_send![&*collection, localizedTitle];
                let (Some(id), Some(title)) = (id, title) else {
                    continue;
                };
                let name = title.to_string().trim().to_owned();
                if name.is_empty() {
                    continue;
                }
                let count = album_image_count(&collection).unwrap_or(0);
                if count == 0 {
                    continue;
                }
                albums.push(LibraryAlbum {
                    id: id.to_string(),
                    name,
                    count,
                });
            }
            albums.sort_by(|a, b| {
                a.name
                    .to_lowercase()
                    .cmp(&b.name.to_lowercase())
                    .then_with(|| a.id.cmp(&b.id))
            });
            Ok(albums)
        }
    }

    fn album_image_count(collection: &AnyObject) -> Option<u32> {
        // SAFETY: PHAsset fetch in a known collection; count only.
        unsafe {
            let cls = AnyClass::get(c"PHAsset")?;
            let options = fetch_options(Some("mediaType == 1")).ok()?;
            let assets: Option<Retained<AnyObject>> = msg_send![
                cls,
                fetchAssetsInAssetCollection: collection,
                options: &*options
            ];
            let assets = assets?;
            let count: usize = msg_send![&*assets, count];
            Some(count as u32)
        }
    }

    pub(in super::super) fn list(
        data_dir: &Path,
        gate: &StorageGate,
        album_id: &str,
        offset: u32,
        limit: u32,
    ) -> Result<(Vec<LibraryItem>, u32, bool), CommandError> {
        ensure_authorized()?;
        let result = if album_id.is_empty() {
            fetch_all_images()?
        } else {
            fetch_album_assets(album_id)?
        };
        // SAFETY: PHFetchResult count is a plain NSUInteger getter.
        let total: usize = unsafe { msg_send![&*result, count] };
        let start = (offset as usize).min(total);
        let end = start.saturating_add(limit as usize).min(total);
        let mut items = Vec::with_capacity(end.saturating_sub(start));
        for index in start..end {
            let Some(asset) = result_at(&result, index) else {
                continue;
            };
            let Some((id, width, height, taken_at)) = asset_info(&asset) else {
                continue;
            };
            let thumb_path = ensure_thumbnail(data_dir, gate, &asset, &id).unwrap_or_default();
            items.push(LibraryItem {
                id,
                thumb_path,
                width,
                height,
                taken_at,
            });
        }
        Ok((items, total as u32, end < total))
    }

    pub(in super::super) fn preview(
        data_dir: &Path,
        gate: &StorageGate,
        id: &str,
    ) -> Result<String, CommandError> {
        ensure_authorized()?;
        let dir = super::super::library_previews_dir(data_dir);
        let target = cache_path(&dir, "preview", id);
        if target.is_file() {
            return Ok(target.to_string_lossy().into_owned());
        }
        let assets = fetch_assets_by_ids(&[id.to_owned()])?;
        let asset = assets.get(id).ok_or_else(error::invalid_input)?;
        let image = request_image(asset, PREVIEW_EDGE, CONTENT_MODE_ASPECT_FIT)
            .ok_or_else(error::internal)?;
        adopt_staged(gate, &dir, &target, |staged| {
            super::super::ios::write_jpeg(&image, staged, Some(PREVIEW_EDGE as u32), 0.85)
                .map(|_| ())
        })?;
        if let Err(failure) = super::super::ios::protect_file(&target) {
            let _ = std::fs::remove_file(&target);
            return Err(failure);
        }
        Ok(target.to_string_lossy().into_owned())
    }

    pub(in super::super) fn import(
        data_dir: &Path,
        gate: &StorageGate,
        ids: &[String],
    ) -> Result<(Vec<PickedImage>, u32), CommandError> {
        ensure_authorized()?;
        if ids.is_empty() {
            return Ok((Vec::new(), 0));
        }
        let drafts = super::super::drafts_dir(data_dir);
        let assets = fetch_assets_by_ids(ids)?;
        let mut picks = Vec::with_capacity(ids.len());
        let mut failed = 0u32;
        for id in ids {
            let Some(asset) = assets.get(id) else {
                failed += 1;
                continue;
            };
            let Some(bytes) = request_original_bytes(asset) else {
                failed += 1;
                continue;
            };
            let filename = original_filename(asset);
            match stage_picked(bytes, filename, &drafts, gate) {
                Ok(drafted) => {
                    let path = drafted.path.clone();
                    match super::super::ios::describe_drafted(drafted, gate) {
                        Ok(image) => picks.push(image),
                        Err(_) => {
                            let _ = std::fs::remove_file(&path);
                            failed += 1;
                        }
                    }
                }
                Err(_) => failed += 1,
            }
        }
        Ok((picks, failed))
    }
}

#[cfg(not(target_os = "ios"))]
mod imp {
    use std::path::Path;

    use keel_contracts::error::CommandError;
    use keel_session::StorageGate;

    use super::super::{LibraryAlbum, LibraryItem, PickedImage};
    use crate::error;

    fn unsupported<T>() -> Result<T, CommandError> {
        Err(error::internal())
    }

    pub(in super::super) fn albums(
        _data_dir: &Path,
        _gate: &StorageGate,
    ) -> Result<Vec<LibraryAlbum>, CommandError> {
        unsupported()
    }

    pub(in super::super) fn list(
        _data_dir: &Path,
        _gate: &StorageGate,
        _album_id: &str,
        _offset: u32,
        _limit: u32,
    ) -> Result<(Vec<LibraryItem>, u32, bool), CommandError> {
        unsupported()
    }

    pub(in super::super) fn preview(
        _data_dir: &Path,
        _gate: &StorageGate,
        _id: &str,
    ) -> Result<String, CommandError> {
        unsupported()
    }

    pub(in super::super) fn import(
        _data_dir: &Path,
        _gate: &StorageGate,
        _ids: &[String],
    ) -> Result<(Vec<PickedImage>, u32), CommandError> {
        unsupported()
    }
}

pub(super) use imp::{albums, import, list, preview};
