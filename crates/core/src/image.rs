//! Uploaded images (covers, banners, screenshots, avatars) are named by their content, so a
//! client can tell whether the server already has one without sending it.

/// Largest image the server accepts.
pub const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;

/// The image's file type (`png`, `jpg`, `gif` or `webp`) from its first bytes.
pub fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("gif")
    } else if b.len() > 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

/// The id the server gives these bytes: `<first 32 hex of BLAKE3>.<ext>`.
pub fn image_id(bytes: &[u8]) -> Option<String> {
    let ext = sniff(bytes)?;
    Some(format!("{}.{ext}", &blake3::hash(bytes).to_hex()[..32]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        assert_eq!(image_id(b"nope"), None);
        let png = b"\x89PNG\r\n\x1a\nrest";
        let id = image_id(png).unwrap();
        assert!(id.ends_with(".png") && id.len() == 36, "{id}");
    }
}
