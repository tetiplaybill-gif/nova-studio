//! Terminal protection for macOS: a managed zsh snippet routes the `claude` and `codex`
//! commands through the console's `--mac-run` gate, which checks the exit and the
//! launch lock before replacing itself with the real CLI. The user's shell files are
//! only touched between NOVA's markers; a one-time backup is kept.
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const BEGIN: &str = "# >>> NOVA Guard terminal protection >>>";
const END: &str = "# <<< NOVA Guard terminal protection <<<";
const HOOK_FILE: &str = "terminal-hook.zsh";

fn home() -> io::Result<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| io::Error::other("无法确定用户目录"))
}

/// zsh reads `$ZDOTDIR/.zshrc` when ZDOTDIR is set, otherwise `~/.zshrc`.
pub(crate) fn zshrc_path() -> io::Result<PathBuf> {
    let dir = std::env::var_os("ZDOTDIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map_or_else(home, Ok)?;
    Ok(dir.join(".zshrc"))
}

fn quote(path: &Path) -> io::Result<String> {
    let s = path
        .to_str()
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or_else(|| io::Error::other("路径含无法写入终端配置的字符"))?;
    Ok(format!("'{}'", s.replace('\'', r"'\''")))
}

fn console_executable() -> io::Result<PathBuf> {
    let helper = std::env::current_exe()?;
    let gui = helper
        .parent()
        .and_then(Path::parent)
        .map(|contents| contents.join("MacOS/nova-guard-gui"))
        .filter(|p| p.is_file())
        .ok_or_else(|| io::Error::other("只能从 NOVA Guard.app 内开启终端保护"))?;
    Ok(gui)
}

pub(crate) fn hook_script(gui: &Path) -> io::Result<String> {
    Ok(format!(
        r#"# NOVA Guard terminal protection. This file is managed by NOVA Guard and is rewritten
# whenever protection is turned on. To bypass once, run `command claude` or `command codex`.
typeset -g __nova_guard_gui={gui}
__nova_guard_run() {{
  local name=$1 id=$2
  shift 2
  if [[ ! -x $__nova_guard_gui ]]; then
    print -u2 "NOVA Guard：找不到应用（可能已移动或删除），已拦截 $name。请打开 NOVA Guard，在「总览」重新开启终端保护；临时跳过可运行：command $name"
    return 126
  fi
  "$__nova_guard_gui" --mac-run "$id" "$@"
}}
claude() {{ __nova_guard_run claude claude-code "$@"; }}
codex() {{ __nova_guard_run codex codex "$@"; }}
"#,
        gui = quote(gui)?
    ))
}

fn strip_block(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut skipping = false;
    for line in text.split_inclusive('\n') {
        let t = line.trim_end();
        if t == BEGIN {
            skipping = true;
            continue;
        }
        if skipping {
            if t == END {
                skipping = false;
            }
            continue;
        }
        out.push_str(line);
    }
    out
}

fn block(hook: &Path) -> io::Result<String> {
    let q = quote(hook)?;
    Ok(format!("{BEGIN}\n[ -f {q} ] && source {q}\n{END}\n"))
}

pub(crate) fn installed(data: &Path) -> bool {
    let Some(root) = data.parent() else {
        return false;
    };
    root.join(HOOK_FILE).is_file()
        && zshrc_path()
            .and_then(fs::read_to_string)
            .is_ok_and(|s| s.lines().any(|l| l.trim_end() == BEGIN))
}

fn write_atomic(path: &Path, text: &str, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let tmp = path.with_extension(format!("nova-tmp-{}", std::process::id()));
    fs::write(&tmp, text)?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?;
    fs::rename(&tmp, path)
}

/// Installs or removes the hook. Returns a short description for the console.
pub(crate) fn configure(data: &Path, install: bool) -> io::Result<String> {
    let root = data
        .parent()
        .ok_or_else(|| io::Error::other("缺少 NOVA 数据目录"))?;
    let hook = root.join(HOOK_FILE);
    let rc = zshrc_path()?;
    if fs::symlink_metadata(&rc).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(io::Error::other(
            "~/.zshrc 是符号链接（可能由 dotfiles 管理）。为避免改动链接目标，请手动加入：source ~/Library/Application\\ Support/NOVA\\ Guard/terminal-hook.zsh",
        ));
    }
    let current = match fs::read_to_string(&rc) {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    let mut next = strip_block(&current);
    if install {
        write_atomic(&hook, &hook_script(&console_executable()?)?, 0o644)?;
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&block(&hook)?);
    }
    if next != current {
        let backup = rc.with_file_name(".zshrc.nova-guard-backup");
        if !current.is_empty() && !backup.exists() {
            fs::write(&backup, &current)?;
        }
        let mode = fs::metadata(&rc).map_or(0o644, |m| {
            use std::os::unix::fs::PermissionsExt;
            m.permissions().mode() & 0o7777
        });
        write_atomic(&rc, &next, mode)?;
    }
    if !install {
        match fs::remove_file(&hook) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        return Ok("已移除终端保护；新开的终端窗口中 claude / codex 恢复为直接运行。".into());
    }
    Ok("已开启终端保护：新开的终端窗口中运行 claude 或 codex 前会先核验出口和启动锁。已打开的窗口可执行 exec zsh 生效。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_is_replaced_not_duplicated_and_user_lines_survive() {
        let hook = Path::new("/Users/a b/Library/Application Support/NOVA Guard/terminal-hook.zsh");
        let user = "export PATH=$HOME/bin:$PATH\nalias ll='ls -l'";
        let once = format!("{}\n{}", strip_block(user), block(hook).unwrap());
        let twice = format!("{}{}", strip_block(&once), block(hook).unwrap());
        assert_eq!(twice.matches(BEGIN).count(), 1);
        assert!(twice.starts_with("export PATH=$HOME/bin:$PATH\nalias ll='ls -l'\n"));
        assert!(twice.contains(
            "source '/Users/a b/Library/Application Support/NOVA Guard/terminal-hook.zsh'"
        ));
        assert_eq!(
            strip_block(&twice),
            "export PATH=$HOME/bin:$PATH\nalias ll='ls -l'\n"
        );
    }

    #[test]
    fn script_quotes_paths_and_defines_both_commands() {
        let s = hook_script(Path::new(
            "/Applications/It's NOVA.app/Contents/MacOS/nova-guard-gui",
        ))
        .unwrap();
        assert!(s.contains(r"'/Applications/It'\''s NOVA.app/Contents/MacOS/nova-guard-gui'"));
        assert!(s.contains("claude() { __nova_guard_run claude claude-code \"$@\"; }"));
        assert!(s.contains("codex() { __nova_guard_run codex codex \"$@\"; }"));
        assert!(quote(Path::new("/tmp/a\nb")).is_err());
    }
}
