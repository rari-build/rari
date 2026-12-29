//! Dependency-free so that Anneal can verify this file as a crate of its own.
//! See `proofs/cache-freshness`.

/// Whether a tag is unchanged since `since`, a number of revalidations. A tag the
/// record does not list may have been forgotten, so `forgotten_at` counts for it.
pub fn is_tag_unchanged(is_listed: bool, listed_at: u64, forgotten_at: u64, since: u64) -> bool {
    let revalidated_at = if is_listed { listed_at } else { forgotten_at };
    revalidated_at <= since
}
