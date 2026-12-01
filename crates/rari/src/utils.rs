use std::{
    env,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use cow_utils::CowUtils;
use url::Url;

fn normalize_path(path: &Path) -> PathBuf {
    let mut components = Vec::new();

    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = components.last()
                    && matches!(last, Component::Normal(_))
                {
                    components.pop();
                } else if components
                    .first()
                    .is_some_and(|c| matches!(c, Component::RootDir | Component::Prefix(_)))
                {
                } else {
                    components.push(component);
                }
            }
            _ => {
                components.push(component);
            }
        }
    }

    components.iter().collect()
}

pub fn path_to_file_url(path: &Path) -> String {
    let absolute_path = if path.is_absolute() {
        normalize_path(path)
    } else {
        let joined =
            env::current_dir().map(|cwd| cwd.join(path)).unwrap_or_else(|_| path.to_path_buf());

        normalize_path(&joined)
    };

    Url::from_file_path(&absolute_path).map(|url| url.to_string()).unwrap_or_else(|()| {
        let path_str = absolute_path.to_string_lossy().cow_replace('\\', "/").into_owned();
        if path_str.starts_with('/') {
            format!("file://{path_str}")
        } else {
            format!("file:///{path_str}")
        }
    })
}

#[inline]
#[must_use]
pub fn duration_millis_u64(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

#[inline]
#[must_use]
pub fn u64_to_usize(value: u64) -> usize {
    usize::try_from(value).unwrap_or(usize::MAX)
}

#[inline]
#[must_use]
pub fn u32_to_u16(value: u32) -> u16 {
    u16::try_from(value).unwrap_or(u16::MAX)
}

#[cfg(test)]
#[expect(clippy::cast_possible_truncation, clippy::cast_precision_loss, clippy::cast_sign_loss)]
#[inline]
#[must_use]
pub fn usize_fraction_ceil(value: usize, factor: f64) -> usize {
    (value as f64 * factor).ceil() as usize
}

#[expect(clippy::cast_possible_truncation)]
#[inline]
#[must_use]
pub const fn u16_to_u8(value: u16) -> u8 {
    value as u8
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
#[inline]
#[must_use]
pub const fn f32_to_u32(value: f32) -> u32 {
    value as u32
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
#[inline]
#[must_use]
pub const fn f32_to_u8(value: f32) -> u8 {
    value as u8
}

#[expect(clippy::cast_possible_truncation)]
#[inline]
#[must_use]
pub const fn f32_to_i32(value: f32) -> i32 {
    value as i32
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
#[inline]
#[must_use]
pub const fn f32_to_usize(value: f32) -> usize {
    value as usize
}

#[expect(clippy::cast_possible_truncation)]
#[inline]
#[must_use]
pub const fn f64_to_f32(value: f64) -> f32 {
    value as f32
}

#[expect(clippy::cast_precision_loss)]
#[inline]
#[must_use]
pub const fn u32_to_f32(value: u32) -> f32 {
    value as f32
}

#[expect(clippy::cast_precision_loss)]
#[inline]
#[must_use]
pub const fn i32_to_f32(value: i32) -> f32 {
    value as f32
}

#[expect(clippy::cast_precision_loss)]
#[inline]
#[must_use]
pub const fn usize_to_f32(value: usize) -> f32 {
    value as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_unix_path() {
        let path = PathBuf::from("/home/user/file.js");
        let url = path_to_file_url(&path);
        assert!(url.starts_with("file:///"));
        assert!(url.contains("file.js"));
    }

    #[test]
    #[cfg(windows)]
    fn test_windows_path() {
        let path = PathBuf::from(r"C:\Users\file.js");
        let url = path_to_file_url(&path);
        assert!(url.starts_with("file:///"));
        assert!(url.contains("C:/"));
        assert!(!url.contains("\\"));
    }

    #[test]
    fn test_relative_path_fallback() {
        let path = PathBuf::from("relative/file.js");
        let url = path_to_file_url(&path);
        assert!(url.starts_with("file:///"));
        assert!(url.contains("file.js"));
    }

    #[test]
    fn test_dot_segment_relative_path() {
        let path = PathBuf::from("./file.js");
        let url = path_to_file_url(&path);
        assert!(url.starts_with("file:///"));
        assert!(url.contains("file.js"));

        let url2 = path_to_file_url(&path);
        assert_eq!(url, url2);
    }

    #[test]
    fn test_parent_directory_segment() {
        let path = PathBuf::from("a/../file.js");
        let url = path_to_file_url(&path);
        assert!(url.starts_with("file:///"));
        assert!(url.contains("file.js"));

        let url2 = path_to_file_url(&path);
        assert_eq!(url, url2);
    }

    #[test]
    fn test_complex_dot_segments() {
        let path = PathBuf::from("./a/b/../c/./file.js");
        let url = path_to_file_url(&path);
        assert!(url.starts_with("file:///"));
        assert!(url.contains("file.js"));

        let url2 = path_to_file_url(&path);
        assert_eq!(url, url2);
    }

    #[test]
    fn test_dot_segments_are_normalized() {
        let relative = PathBuf::from("a/../file.js");
        let url = path_to_file_url(&relative);

        assert!(
            !url.contains(".."),
            "URL contains unnormalized '..' segments: {url}. This will break Deno module cache!"
        );
    }
}
