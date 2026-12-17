//! Which machine a session's finish or question rings on, pc1 or the Mac
//! (Alexis, 17/12/2026): a machine counts while Alexis touched it (keyboard,
//! mouse, trackpad) within `IDLE`, unlocked; both count, the one touched
//! last rings; neither, each rings its own. One rule for both directions:
//! pc1 for its sessions (`mac::tell`), the Mac for its own (`pc1::tell`).
//!
//! Each machine measures its own idle time (`pc1_presence`, `mac_presence`)
//! and tells the other in its presence message (`idle`, whole seconds since
//! the last input): relative, never a wall-clock time, the two clocks may
//! differ. The other ages it by the time since it came (`Seen::aged`). The
//! aged value can only run past the truth (a newer touch lowers it), so a
//! machine also reports a fresh touch after a pause at once
//! (`worth_telling`), not only on its 60 s beat.
//!
//! Choosing the other machine only sends it the note: the sender stays
//! silent on its word alone (`peerNotified`, `notified`), never on this.

use std::time::Duration;

/// No key, mouse nor trackpad for this long: Alexis is not at that machine.
/// Long on purpose: a video watched at a machine leaves its keyboard alone,
/// and a machine ringing an empty room costs little, the other then away
/// too.
pub const IDLE: Duration = Duration::from_secs(10 * 60);

/// How far the other machine's aged estimate of this one's idle may run
/// past the truth before a report goes: while Alexis types, one every 10 s
/// at most; a touch after a longer pause, within a tick.
pub const SLACK: Duration = Duration::from_secs(10);

/// A machine as it says it is, or as the other last heard it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Seen {
    /// Its own conditions: pc1's session unlocked and touched within `IDLE`
    /// (its `pc1Presence`); the Mac's window past Touch ID, lid open, screen
    /// unlocked (its `presence`, which pc1's Chrome mirror also reads).
    pub present: bool,
    /// Since its last input; None when unknown (an older peer, or a pc1
    /// whose last input was the Chrome mirror's replay).
    pub idle: Option<Duration>,
}

impl Seen {
    /// Alexis is at it: present and, when its idle is known, touched within
    /// `IDLE`. An older peer that does not say its idle counts as it did.
    pub fn counts(self) -> bool {
        self.present && self.idle.is_none_or(|idle| idle < IDLE)
    }

    /// As it stands `elapsed` after it was said: no newer input known.
    pub fn aged(self, elapsed: Duration) -> Self {
        Self {
            // Saturating: `idle` comes from the other machine.
            idle: self.idle.map(|idle| idle.saturating_add(elapsed)),
            ..self
        }
    }

    /// The `idle` field of a presence message, in whole seconds.
    pub fn idle_secs(self) -> Option<u64> {
        self.idle.map(|idle| idle.as_secs())
    }

    /// From a presence message's fields.
    pub fn from_message(present: bool, idle_secs: Option<u64>) -> Self {
        Self {
            present,
            idle: idle_secs.map(Duration::from_secs),
        }
    }
}

/// Where a session's finish or question rings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rings {
    /// The machine the session runs on.
    Here,
    /// The other one: it gets the note, and this one stays silent only on
    /// its word.
    There,
}

/// Who rings a finish or question of a session running here. `here`: this
/// machine as of its last tick (up to 2 s fresh: a near tie leans here);
/// `there`: the other as last heard and aged, None without a
/// link or a fresh report. `there_is_mac`: the session is pc1's, and an
/// older Mac that does not say its idle takes it when present, as before.
pub fn who_rings(here: Seen, there: Option<Seen>, there_is_mac: bool) -> Rings {
    let Some(there) = there.filter(|there| there.counts()) else {
        return Rings::Here;
    };
    if !here.counts() {
        return Rings::There;
    }
    match (here.idle, there.idle) {
        (Some(here), Some(there)) if there < here => Rings::There,
        (Some(_), Some(_)) => Rings::Here,
        // Either idle unknown: today's rule, the Mac first.
        _ if there_is_mac => Rings::There,
        _ => Rings::Here,
    }
}

/// Whether this machine reports itself now, `told` being its last report,
/// said `since` ago, and `now` its state: its presence or its counting
/// changed for the other, or the other's aged estimate of its idle runs past
/// the truth by more than `SLACK` (a fresh touch).
pub fn worth_telling(told: Seen, since: Duration, now: Seen) -> bool {
    let heard = told.aged(since);
    if heard.present != now.present || heard.counts() != now.counts() {
        return true;
    }
    match (heard.idle, now.idle) {
        (Some(heard), Some(now)) => now.saturating_add(SLACK) < heard,
        (None, None) => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(secs: u64) -> Seen {
        Seen {
            present: true,
            idle: Some(Duration::from_secs(secs)),
        }
    }

    const AWAY: Seen = Seen {
        present: false,
        idle: None,
    };
    /// An older peer: present, idle unsaid.
    const OLD: Seen = Seen {
        present: true,
        idle: None,
    };

    #[test]
    fn a_machine_counts_while_touched_within_ten_minutes_and_unlocked() {
        assert!(at(0).counts());
        assert!(at(599).counts());
        assert!(!at(600).counts());
        let locked = Seen {
            present: false,
            ..at(0)
        };
        assert!(!locked.counts());
        assert!(OLD.counts(), "an older peer counts as it says");
        assert!(!AWAY.counts());
    }

    #[test]
    fn both_touched_the_last_one_rings() {
        // Alexis types on pc1, the Mac open beside it, untouched for 3 min.
        assert_eq!(who_rings(at(2), Some(at(180)), true), Rings::Here);
        assert_eq!(who_rings(at(180), Some(at(2)), false), Rings::There);
        // The other way round.
        assert_eq!(who_rings(at(180), Some(at(2)), true), Rings::There);
        assert_eq!(who_rings(at(2), Some(at(180)), false), Rings::Here);
        // A tie stays here.
        assert_eq!(who_rings(at(5), Some(at(5)), true), Rings::Here);
    }

    #[test]
    fn only_one_touched_it_rings() {
        for there_is_mac in [true, false] {
            assert_eq!(who_rings(at(700), Some(at(30)), there_is_mac), Rings::There);
            assert_eq!(who_rings(at(30), Some(at(700)), there_is_mac), Rings::Here);
            assert_eq!(who_rings(AWAY, Some(at(30)), there_is_mac), Rings::There);
            assert_eq!(who_rings(at(30), Some(AWAY), there_is_mac), Rings::Here);
        }
    }

    #[test]
    fn neither_touched_or_no_link_each_rings_its_own() {
        for there_is_mac in [true, false] {
            assert_eq!(who_rings(at(700), Some(at(900)), there_is_mac), Rings::Here);
            assert_eq!(who_rings(AWAY, Some(AWAY), there_is_mac), Rings::Here);
            assert_eq!(who_rings(at(0), None, there_is_mac), Rings::Here);
            assert_eq!(who_rings(AWAY, None, there_is_mac), Rings::Here);
        }
    }

    #[test]
    fn an_older_peer_without_idle_behaves_as_before() {
        // pc1's session: an older Mac present takes it, as before.
        assert_eq!(who_rings(at(0), Some(OLD), true), Rings::There);
        assert_eq!(who_rings(AWAY, Some(OLD), true), Rings::There);
        // The Mac's session: an older pc1 takes it only with the Mac away.
        assert_eq!(who_rings(at(0), Some(OLD), false), Rings::Here);
        assert_eq!(who_rings(at(700), Some(OLD), false), Rings::There);
        assert_eq!(who_rings(AWAY, Some(OLD), false), Rings::There);
    }

    #[test]
    fn a_report_ages_from_its_arrival() {
        let heard = at(100).aged(Duration::from_secs(60));
        assert_eq!(heard, at(160));
        assert!(!at(590).aged(Duration::from_secs(10)).counts());
        assert_eq!(OLD.aged(Duration::from_secs(60)), OLD);
        // An absurd idle from the other machine never overflows.
        let absurd = Seen::from_message(true, Some(u64::MAX));
        assert!(!absurd.aged(Duration::from_secs(60)).counts());
        assert!(!worth_telling(absurd, Duration::from_secs(2), absurd));
    }

    #[test]
    fn a_fresh_touch_is_told_at_once_steady_typing_every_slack() {
        let beat = Duration::from_secs(2);
        // Nothing new: the aged estimate is right.
        assert!(!worth_telling(at(300), beat, at(302)));
        // Touched after 5 min: told at once.
        assert!(worth_telling(at(300), beat, at(0)));
        // Steady typing: told once the estimate runs SLACK past the truth.
        assert!(!worth_telling(at(0), Duration::from_secs(10), at(0)));
        assert!(worth_telling(at(0), Duration::from_secs(11), at(0)));
        // Presence, counting or the idle's knowledge changed.
        assert!(worth_telling(at(0), beat, AWAY));
        assert!(worth_telling(AWAY, beat, at(0)));
        assert!(
            !worth_telling(at(598), beat, at(600)),
            "the other ages it past IDLE itself"
        );
        assert!(!worth_telling(AWAY, beat, AWAY));
        assert!(worth_telling(OLD, beat, at(0)));
    }

    #[test]
    fn the_message_fields_round_trip() {
        let seen = Seen::from_message(true, Some(42));
        assert_eq!(seen, at(42));
        assert_eq!(seen.idle_secs(), Some(42));
        assert_eq!(Seen::from_message(true, None), OLD);
    }
}
