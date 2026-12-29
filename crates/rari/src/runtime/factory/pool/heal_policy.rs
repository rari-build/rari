//! Dependency-free so that Anneal can verify this file as a crate of its own.
//! See `proofs/heal-policy`.

/// Disable automatic healing (tests / explicit recovery only).
pub const HEAL_DISABLED: u64 = u64::MAX;

/// An unhealthy slot may be healed once its quarantine is over. While no slot is
/// healthy, each unhealthy one also gets a single attempt before that.
#[expect(clippy::implicit_saturating_sub, reason = "Anneal cannot verify calls into core yet")]
pub fn may_heal(
    is_healthy: bool,
    unhealthy_since_ms: u64,
    now_ms: u64,
    heal_after_ms: u64,
    any_slot_healthy: bool,
    already_attempted: bool,
) -> bool {
    if is_healthy || unhealthy_since_ms == 0 || heal_after_ms == HEAL_DISABLED {
        return false;
    }
    let quarantined_for_ms =
        if now_ms > unhealthy_since_ms { now_ms - unhealthy_since_ms } else { 0 };
    if quarantined_for_ms >= heal_after_ms {
        return true;
    }
    !any_slot_healthy && !already_attempted
}
