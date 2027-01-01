use std::{
    ffi::OsString,
    fs::Metadata,
    path::{Path, PathBuf},
};

use tokio::fs;

use crate::server::compression::CompressionEncoding;

fn copy_of(file: &Path, encoding: CompressionEncoding) -> Option<PathBuf> {
    let extension = match encoding {
        CompressionEncoding::Brotli => ".br",
        CompressionEncoding::Zstd => ".zst",
        CompressionEncoding::Gzip | CompressionEncoding::Identity => return None,
    };
    let mut path = OsString::from(file);
    path.push(extension);
    Some(PathBuf::from(path))
}

fn is_up_to_date(copy: &Metadata, original: &Metadata) -> bool {
    match (copy.modified(), original.modified()) {
        (Ok(copied), Ok(changed)) => copy.is_file() && copied >= changed,
        _ => false,
    }
}

/// Reads the copy of `file` compressed at build time that suits the client best. A copy older
/// than the file is ignored, because something changed the file after the build.
pub(super) async fn read_precompressed(
    file: &Path,
    accept_encoding: Option<&str>,
) -> Option<(Vec<u8>, &'static str)> {
    let original = fs::metadata(file).await.ok()?;
    for encoding in CompressionEncoding::precompressed_for(accept_encoding) {
        let (Some(copy), Some(name)) = (copy_of(file, encoding), encoding.as_header_value()) else {
            continue;
        };
        let Ok(metadata) = fs::metadata(&copy).await else {
            continue;
        };
        if is_up_to_date(&metadata, &original)
            && let Ok(content) = fs::read(&copy).await
        {
            return Some((content, name));
        }
    }
    None
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use std::{
        env,
        fs::{self, File},
        path::PathBuf,
        time::{Duration, SystemTime},
    };

    use uuid::Uuid;

    use super::read_precompressed;

    struct Assets(PathBuf);

    impl Assets {
        fn new(copies: &[&str]) -> Self {
            let dir = env::temp_dir().join(format!("rari-precompressed-{}", Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("main.js"), "original").unwrap();
            for copy in copies {
                fs::write(dir.join(format!("main.js.{copy}")), *copy).unwrap();
            }
            Self(dir)
        }

        async fn read(&self, accept: Option<&str>) -> Option<&'static str> {
            let (content, encoding) = read_precompressed(&self.0.join("main.js"), accept).await?;
            let expected = if encoding == "zstd" { "zst" } else { encoding };
            assert_eq!(content, expected.as_bytes());
            Some(encoding)
        }
    }

    impl Drop for Assets {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn brotli_is_sent_before_zstd() {
        let assets = Assets::new(&["br", "zst"]);
        assert_eq!(assets.read(Some("gzip, deflate, br, zstd")).await, Some("br"));
        assert_eq!(assets.read(Some("gzip, zstd")).await, Some("zstd"));
        assert_eq!(assets.read(Some("br;q=0.5, zstd")).await, Some("zstd"));
    }

    #[tokio::test]
    async fn a_missing_copy_falls_back_to_the_next_one() {
        let assets = Assets::new(&["zst"]);
        assert_eq!(assets.read(Some("br, zstd")).await, Some("zstd"));
        assert_eq!(assets.read(Some("br")).await, None);
    }

    #[tokio::test]
    async fn a_copy_is_only_sent_to_clients_that_want_it() {
        let assets = Assets::new(&["br", "zst"]);
        for accept in [None, Some("gzip"), Some("br;q=0, zstd;q=0"), Some("gzip, br;q=0.5")] {
            assert_eq!(assets.read(accept).await, None, "{accept:?}");
        }
    }

    #[tokio::test]
    async fn a_copy_older_than_its_file_is_ignored() {
        let assets = Assets::new(&["br", "zst"]);
        let later = SystemTime::now() + Duration::from_secs(10);
        let original = File::options().write(true).open(assets.0.join("main.js")).unwrap();
        original.set_modified(later).unwrap();

        assert_eq!(assets.read(Some("br, zstd")).await, None);
    }
}
