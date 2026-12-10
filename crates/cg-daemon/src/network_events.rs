//! Priority inbox for local network changes. OS callbacks do not wait for the
//! coordinator, run a probe, or take a firewall lock. Only the coordinator
//! applies changes, and an already-full ordinary queue cannot lose a wakeup.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(Clone, Copy)]
pub(crate) enum NetworkNotice {
    Topology,
    Suspend,
    Resume,
    Subscription(bool),
}

#[derive(Default)]
pub struct NetworkChanges {
    pub(crate) resumed: Option<bool>,
    pub(crate) subscribed: Option<bool>,
    sequence: u64,
}

#[derive(Default)]
pub(crate) struct NetworkInbox {
    pending: Mutex<Option<NetworkChanges>>,
    observed: AtomicU64,
    applied: AtomicU64,
}

impl NetworkInbox {
    pub(crate) fn record(&self, notice: NetworkNotice) -> bool {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let needs_wake = pending.is_none();
        let batch = pending.get_or_insert_with(NetworkChanges::default);
        match notice {
            NetworkNotice::Topology => {}
            NetworkNotice::Suspend => batch.resumed = Some(false),
            NetworkNotice::Resume => batch.resumed = Some(true),
            NetworkNotice::Subscription(available) => batch.subscribed = Some(available),
        }
        batch.sequence = self.observed.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        needs_wake
    }

    pub(crate) fn take(&self) -> Option<NetworkChanges> {
        if self.is_current(self.applied()) {
            return None;
        }
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    pub(crate) fn applied(&self) -> u64 {
        self.applied.load(Ordering::Acquire)
    }

    pub(crate) fn is_current(&self, applied: u64) -> bool {
        self.observed.load(Ordering::Acquire) == applied
    }

    pub(crate) fn acknowledge(&self, sequence: u64) {
        self.applied.store(sequence, Ordering::Release);
    }
}

impl NetworkChanges {
    pub(crate) fn sequence(&self) -> u64 {
        self.sequence
    }
}
