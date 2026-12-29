//! Dependency-free so that Anneal can verify this file as a crate of its own.
//! See `proofs/cache-ttl`.

const MS_PER_SEC: u32 = 1_000;

/// Rounds up, and never to 0, which would store the entry without an expiry.
pub fn ttl_ms_to_secs(ttl_ms: u32) -> u32 {
    if ttl_ms == 0 {
        return 1;
    }
    (ttl_ms - 1) / MS_PER_SEC + 1
}
