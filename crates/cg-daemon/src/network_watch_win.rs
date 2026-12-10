//! Passive IP Helper notifications for both IP families. No route, adapter,
//! proxy or system DNS setting is modified by the production watcher.
use std::ffi::c_void;
use std::sync::{mpsc, Arc, Weak};
use std::time::Duration;
use windows::Win32::Foundation::{BOOLEAN, HANDLE, NO_ERROR, WIN32_ERROR};
use windows::Win32::NetworkManagement::IpHelper::{
    CancelMibChangeNotify2, MibInitialNotification, NotifyIpInterfaceChange, NotifyRouteChange2,
    NotifyUnicastIpAddressChange, MIB_IPFORWARD_ROW2, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE,
    MIB_UNICASTIPADDRESS_ROW,
};
use windows::Win32::Networking::WinSock::AF_UNSPEC;

use crate::coordinator::CoordinatorHandle;
use crate::network_events::NetworkNotice;

unsafe fn on_change(context: *const c_void, kind: MIB_NOTIFICATION_TYPE) {
    if kind != MibInitialNotification && !context.is_null() {
        // This weak reference is pinned until all subscriptions have been cancelled.
        let weak = unsafe { &*context.cast::<Weak<CoordinatorHandle>>() };
        if let Some(coordinator) = weak.upgrade() {
            coordinator.notify_network(NetworkNotice::Topology);
        }
    }
}

unsafe extern "system" fn route(
    context: *const c_void,
    _: *const MIB_IPFORWARD_ROW2,
    kind: MIB_NOTIFICATION_TYPE,
) {
    unsafe { on_change(context, kind) }
}
unsafe extern "system" fn interface(
    context: *const c_void,
    _: *const MIB_IPINTERFACE_ROW,
    kind: MIB_NOTIFICATION_TYPE,
) {
    unsafe { on_change(context, kind) }
}
unsafe extern "system" fn address(
    context: *const c_void,
    _: *const MIB_UNICASTIPADDRESS_ROW,
    kind: MIB_NOTIFICATION_TYPE,
) {
    unsafe { on_change(context, kind) }
}

struct Subscriptions {
    handles: Vec<HANDLE>,
    context: Option<Box<Weak<CoordinatorHandle>>>,
}

impl Subscriptions {
    fn register(coordinator: &Arc<CoordinatorHandle>) -> Result<Self, u32> {
        let context = Box::new(Arc::downgrade(coordinator));
        let pointer = (&*context as *const Weak<CoordinatorHandle>).cast::<c_void>();
        let mut all = Self {
            handles: Vec::with_capacity(3),
            context: Some(context),
        };
        // Request fresh evidence once, only after all three watches are live.
        all.add(|out| unsafe {
            NotifyRouteChange2(AF_UNSPEC, Some(route), pointer, BOOLEAN(0), out)
        })?;
        all.add(|out| unsafe {
            NotifyIpInterfaceChange(AF_UNSPEC, Some(interface), Some(pointer), BOOLEAN(0), out)
        })?;
        all.add(|out| unsafe {
            NotifyUnicastIpAddressChange(AF_UNSPEC, Some(address), Some(pointer), BOOLEAN(0), out)
        })?;
        Ok(all)
    }
    fn add(&mut self, subscribe: impl FnOnce(&mut HANDLE) -> WIN32_ERROR) -> Result<(), u32> {
        let mut handle = HANDLE::default();
        let status = subscribe(&mut handle);
        if status != NO_ERROR {
            return Err(status.0);
        }
        self.handles.push(handle);
        Ok(())
    }
}

impl Drop for Subscriptions {
    fn drop(&mut self) {
        // Called on the supervisor thread, never from the callback. Successful
        // cancellation waits for callbacks. If the OS refuses cancellation we
        // must retain only the tiny weak context, never a live daemon or a dangling pointer.
        let mut cancelled = true;
        for handle in self.handles.drain(..) {
            cancelled &= unsafe { CancelMibChangeNotify2(handle) } == NO_ERROR;
        }
        if !cancelled {
            if let Some(context) = self.context.take() {
                Box::leak(context);
            }
        }
    }
}

pub(crate) struct NetworkWatch {
    stop: Option<mpsc::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl NetworkWatch {
    pub(crate) fn start(coordinator: CoordinatorHandle) -> Self {
        let (stop, stopped) = mpsc::channel();
        coordinator.notify_network(NetworkNotice::Subscription(false));
        let worker = std::thread::Builder::new().name("cg-ip-change-watch".into()).spawn(move || {
            let coordinator = Arc::new(coordinator);
            loop {
                match Subscriptions::register(&coordinator) {
                    Ok(_subscriptions) => {
                        coordinator.notify_network(NetworkNotice::Subscription(true));
                        let _ = stopped.recv();
                        return;
                    }
                    Err(code) => {
                        eprintln!("NOVA: Windows network notification registration failed ({code}); retrying");
                        if stopped.recv_timeout(Duration::from_secs(30)) != Err(mpsc::RecvTimeoutError::Timeout) {
                            return;
                        }
                    }
                }
            }
        }).map_err(|err| eprintln!("NOVA: Windows network watcher could not start: {err}")).ok();
        Self {
            stop: Some(stop),
            worker,
        }
    }
}

impl Drop for NetworkWatch {
    fn drop(&mut self) {
        drop(self.stop.take());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
