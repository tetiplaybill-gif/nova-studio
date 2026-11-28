#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use cg_gui::app::{USAGE, parse_args, run};

fn main() {
    let argv = std::env::args().skip(1);
    // Named pipes and the WFP service are Windows facilities. The macOS build is a UI preview.
    #[cfg(target_os = "macos")]
    let argv = {
        let mut argv: Vec<_> = argv.collect();
        if !argv
            .iter()
            .any(|arg| matches!(arg.as_str(), "--pipe" | "--guardian-pipe" | "--demo"))
        {
            argv.extend(["--demo".to_owned(), "pass".to_owned()]);
        }
        argv.into_iter()
    };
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
    run(args);
}
