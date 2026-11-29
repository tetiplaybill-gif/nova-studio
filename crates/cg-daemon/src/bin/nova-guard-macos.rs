//! Private, per-login host for the same coordinator used by the Windows service.
#[cfg(target_os = "macos")]
fn main() -> std::io::Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--system") {
        return cg_daemon::mac_system::run_system();
    }
    cg_daemon::mac_service::run()
}
#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("This helper runs on macOS.");
    std::process::exit(1);
}
