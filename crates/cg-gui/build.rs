use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn parse_sdk_version(name: &str) -> (u32, u32, u32, u32) {
    let mut parts = name.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn find_rc_exe() -> Option<PathBuf> {
    if let Ok(path) = env::var("PATH") {
        for dir in env::split_paths(&path) {
            let candidate = dir.join("rc.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    for prog_env in ["ProgramFiles(x86)", "ProgramFiles"] {
        let Ok(base) = env::var(prog_env) else {
            continue;
        };
        let bin_root = Path::new(&base).join("Windows Kits").join("10").join("bin");
        let Ok(entries) = fs::read_dir(&bin_root) else {
            continue;
        };
        let mut candidates: Vec<(String, PathBuf)> = entries
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                let rc = e.path().join("x64").join("rc.exe");
                if rc.is_file() { Some((name, rc)) } else { None }
            })
            .collect();
        candidates.sort_by(|a, b| {
            parse_sdk_version(&b.0)
                .cmp(&parse_sdk_version(&a.0))
                .then_with(|| b.0.cmp(&a.0))
        });
        if let Some((_, rc)) = candidates.into_iter().next() {
            return Some(rc);
        }
    }

    None
}

/// Resolves a path and strips the Windows `\\?\` extended-length prefix that `rc.exe` rejects.
fn clean_rc_path(path: &Path) -> PathBuf {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = text.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        resolved
    }
}

fn compile_gui_res(
    rc_exe: &Path,
    out_dir: &Path,
    assets_dir: &Path,
    has_icon: bool,
    major: u32,
    minor: u32,
    patch: u32,
) -> Option<PathBuf> {
    let version_str = format!("{major}.{minor}.{patch}");
    let version_4_str = format!("{major}.{minor}.{patch}.0");
    let rc_path = out_dir.join("claudeguard_gui.rc");
    let res_path = out_dir.join("claudeguard_gui.res");

    let icon_line = if has_icon {
        "1 ICON \"claude.ico\"\n"
    } else {
        ""
    };

    // Intentionally omits `RT_MANIFEST`: `gpui` (`windows-manifest` feature enabled via
    // `gpui_platform`) already embeds `gpui.manifest.xml` (`level="asInvoker"`, `PerMonitorV2`,
    // `Common-Controls` v6, `SegmentHeap`) into `gpui.lib`. Adding `RT_MANIFEST #1` here would
    // trigger MSVC `CVTRES CVT1100` (duplicate resource).
    let rc_content = format!(
        r#"#pragma code_page(65001)
{icon_line}1 VERSIONINFO
FILEVERSION {major},{minor},{patch},0
PRODUCTVERSION {major},{minor},{patch},0
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904B0"
        BEGIN
            VALUE "CompanyName", "NOVA\0"
            VALUE "FileDescription", "NOVA Guard v5 Native GPUI Console & Tray HUD\0"
            VALUE "FileVersion", "{version_4_str}\0"
            VALUE "InternalName", "nova-guard-gui\0"
            VALUE "OriginalFilename", "nova-guard-gui.exe\0"
            VALUE "ProductName", "NOVA Guard\0"
            VALUE "ProductVersion", "{version_str}\0"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"#
    );

    if let Err(err) = fs::write(&rc_path, rc_content) {
        println!("cargo:warning=failed to write {}: {err}", rc_path.display());
        return None;
    }

    let mut cmd = Command::new(rc_exe);
    cmd.arg("/nologo");
    if has_icon {
        cmd.arg("/I").arg(assets_dir);
    }
    cmd.arg("/fo").arg(&res_path).arg(&rc_path);

    match cmd.status() {
        Ok(status) if status.success() && res_path.is_file() => Some(res_path),
        Ok(status) => {
            println!(
                "cargo:warning=rc.exe failed with exit status {status}; nova-guard-gui built without PE resources"
            );
            None
        }
        Err(err) => {
            println!(
                "cargo:warning=failed to invoke rc.exe ({err}); nova-guard-gui built without PE resources"
            );
            None
        }
    }
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=Cargo.toml");
    println!("cargo:rerun-if-changed=../../assets/claude.ico");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/mac_guard/native.m");
        println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
        println!("cargo:rerun-if-env-changed=SDKROOT");
        let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
        let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
            Ok("aarch64") => "arm64",
            Ok("x86_64") => "x86_64",
            _ => panic!("Unsupported macOS architecture"),
        };
        let min = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| "12.0".into());
        assert!(
            Command::new("/usr/bin/xcrun")
                .args([
                    "--sdk",
                    "macosx",
                    "clang",
                    "-arch",
                    arch,
                    "-fobjc-arc",
                    "-fblocks",
                    "-Os"
                ])
                .arg(format!("-mmacosx-version-min={min}"))
                .args(["-c", "src/mac_guard/native.m", "-o"])
                .arg(out.join("nova-mac.o"))
                .status()
                .expect("Apple clang")
                .success()
        );
        let filter_host = "../../macos/filter/Host.m";
        println!("cargo:rerun-if-changed={filter_host}");
        println!("cargo:rerun-if-changed=../../macos/filter/Policy.h");
        assert!(
            Command::new("/usr/bin/xcrun")
                .args([
                    "--sdk",
                    "macosx",
                    "clang",
                    "-arch",
                    arch,
                    "-fobjc-arc",
                    "-fblocks",
                    "-Os"
                ])
                .arg(format!("-mmacosx-version-min={min}"))
                .args(["-c", filter_host, "-o"])
                .arg(out.join("nova-filter-host.o"))
                .status()
                .expect("Apple clang")
                .success()
        );
        assert!(
            Command::new("/usr/bin/ar")
                .arg("rcs")
                .arg(out.join("libnova_mac.a"))
                .arg(out.join("nova-mac.o"))
                .arg(out.join("nova-filter-host.o"))
                .status()
                .expect("Apple ar")
                .success()
        );
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=nova_mac");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=Carbon");
        for framework in [
            "Security",
            "SystemExtensions",
            "NetworkExtension",
            "SystemConfiguration",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        return;
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc")
    {
        return;
    }

    let Some(rc_exe) = find_rc_exe() else {
        println!(
            "cargo:warning=Windows SDK rc.exe not found; nova-guard-gui built without ICON/VERSIONINFO resources"
        );
        return;
    };

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR must be set"));
    let assets_dir = clean_rc_path(&manifest_dir.join("..").join("..").join("assets"));
    let has_icon = assets_dir.join("claude.ico").is_file();
    if !has_icon {
        println!(
            "cargo:warning=assets/claude.ico not found at {}; nova-guard-gui built without embedded icon",
            assets_dir.display()
        );
    }

    let major: u32 = env::var("CARGO_PKG_VERSION_MAJOR")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4);
    let minor: u32 = env::var("CARGO_PKG_VERSION_MINOR")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let patch: u32 = env::var("CARGO_PKG_VERSION_PATCH")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    if let Some(res) = compile_gui_res(
        &rc_exe,
        &out_dir,
        &assets_dir,
        has_icon,
        major,
        minor,
        patch,
    ) {
        println!("cargo:rustc-link-arg-bin=nova-guard-gui={}", res.display());
    }
}
