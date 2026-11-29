use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=src/macos_seal.m");
    println!("cargo:rerun-if-changed=src/macos_process.c");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    println!("cargo:rerun-if-env-changed=SDKROOT");
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    let min = format!(
        "-mmacosx-version-min={}",
        env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "12.0".into())
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let object = out.join("macos_seal.o");
    let archive = out.join("libnova_mac_seal.a");
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        other => panic!("unsupported macOS architecture {other:?}"),
    };
    assert!(Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-arch",
            arch,
            "-fobjc-arc",
            "-Werror",
            "-Wno-deprecated-declarations",
            "-c",
            "src/macos_seal.m",
            "-o"
        ])
        .arg(&object)
        .arg(&min)
        .status()
        .expect("macOS SDK clang")
        .success());
    let process_object = out.join("macos_process.o");
    assert!(Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "clang",
            "-arch",
            arch,
            "-Werror",
            "-c",
            "src/macos_process.c",
            "-o"
        ])
        .arg(&process_object)
        .arg(&min)
        .status()
        .expect("macOS SDK clang")
        .success());
    assert!(Command::new("xcrun")
        .args(["ar", "rcs"])
        .arg(&archive)
        .arg(&object)
        .arg(&process_object)
        .status()
        .expect("macOS SDK ar")
        .success());
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=nova_mac_seal");
    println!("cargo:rustc-link-lib=framework=Security");
    println!("cargo:rustc-link-lib=framework=Foundation");
}
