#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use cg_gui::app::{USAGE, parse_args, run};

fn main() {
    #[cfg(target_os = "macos")]
    let native_action = {
        let mut args = std::env::args_os().skip(1);
        if args.next().as_deref() == Some(std::ffi::OsStr::new("--mac-run")) {
            Some(cg_gui::mac_guard::terminal::run(&args.collect::<Vec<_>>()))
        } else {
            cg_gui::mac_guard::cli(&std::env::args().skip(1).collect::<Vec<_>>())
        }
    };
    #[cfg(target_os = "macos")]
    if let Some(result) = native_action {
        match result {
            Ok(message) => println!("{message}"),
            Err(message) => {
                eprintln!("{message}");
                std::process::exit(1);
            }
        }
        return;
    }
    let argv = std::env::args().skip(1);
    let args = match parse_args(argv) {
        Ok(args) => args,
        Err(msg) if msg == USAGE => {
            println!("{msg}");
            return;
        }
        Err(msg) => {
            eprintln!("{msg}");
            std::process::exit(2);
        }
    };
    #[cfg(target_os = "macos")]
    cg_gui::mac_guard::filter::start();
    run(args);
}
