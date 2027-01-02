//! Validation and bounded read for `clipboard_write_image`.
//!
//! Only a regular file under the app-private `media-tmp/shell` subtree is
//! allowed (`received/`, `drafts/` and outbox previews all live there). Every
//! symlink or `..` fails closed as invalid input; unreadable, empty, oversized
//! or mismatching content answers "not copied" so the UI can show its failure
//! hint without treating a valid tap as a malformed request.

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path};

/// Plaintext cap for clipboard images, matching the product 10 MiB limit.
pub(crate) const MAX_CLIPBOARD_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

const PNG_SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const JPEG_SIGNATURE: [u8; 3] = [0xFF, 0xD8, 0xFF];

/// Only JPEG and PNG are accepted; anything else is an invalid request.
pub(crate) fn normalize_mime(raw: &str) -> Option<&'static str> {
    match raw {
        "image/jpeg" => Some("image/jpeg"),
        "image/png" => Some("image/png"),
        _ => None,
    }
}

fn magic_matches(mime: &str, bytes: &[u8]) -> bool {
    let signature: &[u8] = match mime {
        "image/jpeg" => &JPEG_SIGNATURE,
        "image/png" => &PNG_SIGNATURE,
        _ => return false,
    };
    bytes.len() >= signature.len() && bytes.starts_with(signature)
}

/// Reads a validated clipboard image.
///
/// `Err(())` means invalid input (the command maps it to `INVALID_INPUT`);
/// `Ok(None)` means the file cannot be copied (missing, non-regular, symlinked
/// ancestor, unreadable, empty, over the cap or magic mismatch).
pub(crate) fn read_for_clipboard(
    path: &str,
    mime: &str,
    allowed_root: &Path,
) -> Result<Option<Vec<u8>>, ()> {
    if normalize_mime(mime).is_none() || path.is_empty() {
        return Err(());
    }
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(());
    }
    if !matches!(path.components().next(), Some(Component::RootDir)) {
        return Err(());
    }
    if path
        .components()
        .skip(1)
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(());
    }
    // Lexical membership is decided before touching the file, so a missing
    // out-of-tree path is still an invalid request rather than "not copied".
    let Ok(relative) = path.strip_prefix(allowed_root) else {
        return Err(());
    };
    let root_canonical = match std::fs::canonicalize(allowed_root) {
        Ok(root) => root,
        Err(_) => return Ok(None),
    };
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(None),
    };
    if metadata.file_type().is_symlink() {
        return Err(());
    }
    if !metadata.is_file() {
        return Ok(None);
    }
    let canonical = match std::fs::canonicalize(path) {
        Ok(canonical) => canonical,
        Err(_) => return Ok(None),
    };
    if relative.as_os_str().is_empty() {
        return Ok(None);
    }
    // The target must be exactly the whitelisted root joined with the raw
    // relative path: a symlinked ancestor that leaves (or redirects inside)
    // the allowed tree fails closed.
    if canonical != root_canonical.join(relative) {
        return Err(());
    }
    if metadata.len() == 0 || metadata.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(None);
    }
    let file = match File::open(&canonical) {
        Ok(file) => file,
        Err(_) => return Ok(None),
    };
    let opened = match file.metadata() {
        Ok(opened) => opened,
        Err(_) => return Ok(None),
    };
    if !opened.is_file() || opened.len() == 0 || opened.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    if file
        .take(MAX_CLIPBOARD_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return Ok(None);
    }
    if bytes.is_empty() || bytes.len() as u64 > MAX_CLIPBOARD_IMAGE_BYTES {
        return Ok(None);
    }
    if !magic_matches(mime, &bytes) {
        return Ok(None);
    }
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn root(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "keel-clipboard-image-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("media-tmp").join("shell").join("drafts")).unwrap();
        base
    }

    fn put(root: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = root
            .join("media-tmp")
            .join("shell")
            .join("drafts")
            .join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn allowed(root: &Path) -> PathBuf {
        root.join("media-tmp").join("shell")
    }

    const PNG: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02];
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02];

    #[test]
    fn accepts_png_and_jpeg_inside_the_allowed_tree() {
        let root = root("accept");
        let png = put(&root, "a.png", PNG);
        let jpeg = put(&root, "a.jpg", JPEG);
        let allowed = allowed(&root);
        assert_eq!(
            read_for_clipboard(png.to_str().unwrap(), "image/png", &allowed).unwrap(),
            Some(PNG.to_vec())
        );
        assert_eq!(
            read_for_clipboard(jpeg.to_str().unwrap(), "image/jpeg", &allowed).unwrap(),
            Some(JPEG.to_vec())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_unsupported_mime_and_malformed_paths() {
        let root = root("invalid");
        let png = put(&root, "a.png", PNG);
        let allowed = allowed(&root);
        assert!(normalize_mime("image/gif").is_none());
        assert!(normalize_mime("").is_none());
        assert_eq!(
            read_for_clipboard(png.to_str().unwrap(), "image/gif", &allowed),
            Err(())
        );
        assert_eq!(read_for_clipboard("", "image/png", &allowed), Err(()));
        assert_eq!(
            read_for_clipboard("relative/a.png", "image/png", &allowed),
            Err(())
        );
        let dotdot = allowed
            .join("drafts")
            .join("..")
            .join("drafts")
            .join("a.png");
        assert_eq!(
            read_for_clipboard(dotdot.to_str().unwrap(), "image/png", &allowed),
            Err(())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_paths_outside_the_allowed_tree() {
        let root = root("outside");
        let allowed = allowed(&root);
        let outside = root.join("outside.png");
        std::fs::write(&outside, PNG).unwrap();
        assert_eq!(
            read_for_clipboard(outside.to_str().unwrap(), "image/png", &allowed),
            Err(())
        );
        let missing = root.join("missing-outside.png");
        assert_eq!(
            read_for_clipboard(missing.to_str().unwrap(), "image/png", &allowed),
            Err(())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_and_symlinked_ancestors() {
        let root = root("symlink");
        let allowed = allowed(&root);
        let outside = root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.png"), PNG).unwrap();
        let link = allowed.join("drafts").join("link.png");
        std::os::unix::fs::symlink(outside.join("secret.png"), &link).unwrap();
        assert_eq!(
            read_for_clipboard(link.to_str().unwrap(), "image/png", &allowed),
            Err(())
        );
        std::fs::create_dir_all(root.join("media-tmp").join("shell").join("other")).unwrap();
        let linked_dir = allowed.join("other").join("real");
        std::os::unix::fs::symlink(&outside, &linked_dir).unwrap();
        let through = linked_dir.join("secret.png");
        // The raw path is lexically inside `allowed` but resolves outside.
        assert_eq!(
            read_for_clipboard(through.to_str().unwrap(), "image/png", &allowed),
            Err(())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_directory_and_empty_or_bad_magic_files_are_not_copied() {
        let root = root("content");
        let allowed = allowed(&root);
        assert_eq!(
            read_for_clipboard(
                allowed.join("drafts").join("missing.png").to_str().unwrap(),
                "image/png",
                &allowed
            ),
            Ok(None)
        );
        let empty = put(&root, "empty.png", b"");
        assert_eq!(
            read_for_clipboard(empty.to_str().unwrap(), "image/png", &allowed),
            Ok(None)
        );
        let mismatch = put(&root, "mismatch.png", JPEG);
        assert_eq!(
            read_for_clipboard(mismatch.to_str().unwrap(), "image/png", &allowed),
            Ok(None)
        );
        let directory = allowed.join("drafts");
        assert_eq!(
            read_for_clipboard(directory.to_str().unwrap(), "image/png", &allowed),
            Ok(None)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn enforces_the_ten_mebibyte_cap() {
        let root = root("size");
        let allowed = allowed(&root);
        let mut at_cap = PNG.to_vec();
        at_cap.resize(MAX_CLIPBOARD_IMAGE_BYTES as usize, 0);
        let at_cap_path = put(&root, "at-cap.png", &at_cap);
        assert_eq!(
            read_for_clipboard(at_cap_path.to_str().unwrap(), "image/png", &allowed)
                .unwrap()
                .map(|bytes| bytes.len()),
            Some(MAX_CLIPBOARD_IMAGE_BYTES as usize)
        );
        let mut over_cap = at_cap.clone();
        over_cap.push(0);
        let over_cap_path = put(&root, "over-cap.png", &over_cap);
        assert_eq!(
            read_for_clipboard(over_cap_path.to_str().unwrap(), "image/png", &allowed),
            Ok(None)
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
