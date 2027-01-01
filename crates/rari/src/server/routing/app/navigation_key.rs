use axum::http::HeaderValue;
use bytes::Bytes;
use memchr::memmem;
use uuid::Uuid;

use crate::server::cache::response::CachedResponse;

pub struct NavigationKey(String);

impl NavigationKey {
    pub const HEADER: &'static str = "x-rari-navigation-key";
    const PLACEHOLDER_LENGTH: usize = 32;

    pub fn random() -> Self {
        Self(Uuid::new_v4().simple().to_string())
    }

    pub fn of_cached(cached: &CachedResponse) -> Option<Self> {
        let placeholder = cached.headers.get(Self::HEADER)?.to_str().ok()?;
        (placeholder.len() == Self::PLACEHOLDER_LENGTH).then(|| Self(placeholder.to_string()))
    }

    pub fn placeholder(&self) -> &str {
        &self.0
    }

    pub fn header_value(&self) -> Option<HeaderValue> {
        HeaderValue::from_str(&self.0).ok()
    }

    pub fn fill(&self, body: &[u8], navigation_id: u32) -> Bytes {
        let id = format!("{navigation_id:0width$}", width = Self::PLACEHOLDER_LENGTH);
        let mut filled = body.to_vec();
        for start in memmem::find_iter(body, self.0.as_bytes()) {
            filled[start..start + Self::PLACEHOLDER_LENGTH].copy_from_slice(id.as_bytes());
        }
        Bytes::from(filled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filling_keeps_the_length_that_flight_rows_announce() {
        let key = NavigationKey::random();
        let body =
            [b"0:[\"/a:", key.placeholder().as_bytes(), b"\",\"\xff", key.placeholder().as_bytes()]
                .concat();

        let filled = key.fill(&body, u32::MAX);

        let id = format!("{:032}", u32::MAX);
        assert_eq!(filled, [b"0:[\"/a:", id.as_bytes(), b"\",\"\xff", id.as_bytes()].concat());
        assert_eq!(filled.len(), body.len());
    }

    #[test]
    fn a_body_without_the_placeholder_is_unchanged() {
        let body = b"0:[\"/a:7\"]";
        assert_eq!(NavigationKey::random().fill(body, 9), body.as_slice());
    }

    #[test]
    fn placeholders_are_never_reused() {
        assert_ne!(NavigationKey::random().placeholder(), NavigationKey::random().placeholder());
    }
}
