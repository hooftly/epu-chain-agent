//! The environment the Daemon runs in. A program started from a desktop menu does not get the
//! `PATH` a terminal builds, and that is where Bun and the Harness CLIs usually live. So ask the
//! user's login shell for it, as a terminal would.

use std::ffi::CStr;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const START: &str = "__EPU_CHAIN_PATH_START__";
const END: &str = "__EPU_CHAIN_PATH_END__";

/// Variables an AppImage's launcher adds for itself; they must not reach the user's programs.
const APPIMAGE_VARS: [&str; 4] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];

/// This process's environment without anything an AppImage added: its own variables, and any
/// variable that points into the mounted image (library and plugin paths, for example).
pub fn scrubbed_env(vars: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    let vars: Vec<(String, String)> = vars.into_iter().collect();
    let appdir = vars
        .iter()
        .find(|(k, _)| k == "APPDIR")
        .map(|(_, v)| v.clone())
        .filter(|v| !v.is_empty());
    vars.into_iter()
        .filter(|(k, v)| {
            !APPIMAGE_VARS.contains(&k.as_str())
                && !appdir.as_deref().is_some_and(|dir| v.contains(dir))
        })
        .collect()
}

/// The environment for the Daemon: the scrubbed environment, the resolved `PATH`, and the folder
/// of bundled assets.
pub fn daemon_env(base: &[(String, String)], path: &str, assets: &Path) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = base
        .iter()
        .filter(|(k, _)| k != "PATH" && k != "EPU_CHAIN_ASSETS_DIR")
        .cloned()
        .collect();
    env.push(("PATH".into(), path.into()));
    env.push((
        "EPU_CHAIN_ASSETS_DIR".into(),
        assets.to_string_lossy().into_owned(),
    ));
    env
}

pub fn get<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

/// The user's shell: `$SHELL`, else the password database.
pub fn user_shell(env: &[(String, String)]) -> Option<PathBuf> {
    if let Some(shell) = get(env, "SHELL").filter(|s| s.starts_with('/')) {
        return Some(shell.into());
    }
    passwd_field(|pw| pw.pw_shell)
}

/// The user's home folder: `$HOME`, else the password database.
pub fn home_dir(env: &[(String, String)]) -> Option<PathBuf> {
    if let Some(home) = get(env, "HOME").filter(|h| h.starts_with('/')) {
        return Some(home.into());
    }
    passwd_field(|pw| pw.pw_dir)
}

fn passwd_field(field: impl Fn(&libc::passwd) -> *mut libc::c_char) -> Option<PathBuf> {
    // SAFETY: getpwuid returns a pointer to static storage or null; it is read at once, before any
    // other call could overwrite it.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || field(&*pw).is_null() {
            return None;
        }
        let value = CStr::from_ptr(field(&*pw)).to_string_lossy().into_owned();
        (!value.is_empty()).then(|| value.into())
    }
}

/// Run the user's shell as a login, interactive shell and read its `PATH`. Gives up after
/// `timeout`, since a startup file could wait for input.
pub fn login_shell_path(
    shell: &Path,
    env: &[(String, String)],
    timeout: Duration,
) -> Option<String> {
    let script = format!("printf '%s%s%s' '{START}' \"$PATH\" '{END}'");
    let mut child = Command::new(shell)
        .args(["-l", "-i", "-c", &script])
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    // Read on another thread: a program the startup files leave running may hold the pipe open.
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = String::new();
        let _ = (&mut stdout).take(1 << 20).read_to_string(&mut out);
        let _ = tx.send(out);
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let out = rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()?;
    extract(&out)
}

/// The `PATH` printed between the markers. Startup files may print other text around it.
pub fn extract(out: &str) -> Option<String> {
    let start = out.rfind(START)? + START.len();
    let len = out[start..].find(END)?;
    let path = &out[start..start + len];
    (!path.is_empty() && path.contains('/')).then(|| path.to_string())
}

/// When the login shell cannot be asked: this process's `PATH`, plus the folders where the Bun,
/// Foundry and user-local installers put their programs.
pub fn fallback_path(current: Option<&str>, home: Option<&Path>) -> String {
    let mut dirs: Vec<String> = current
        .unwrap_or("/usr/local/bin:/usr/bin:/bin")
        .split(':')
        .filter(|d| !d.is_empty())
        .map(String::from)
        .collect();
    if let Some(home) = home {
        for extra in [".bun/bin", ".local/bin", ".foundry/bin"] {
            let dir = home.join(extra).to_string_lossy().into_owned();
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    dirs.join(":")
}

/// The first executable file named `name` in `path`.
pub fn find_program(name: &str, path: &str) -> Option<PathBuf> {
    path.split(':')
        .filter(|d| d.starts_with('/'))
        .find_map(|dir| {
            let candidate = Path::new(dir).join(name);
            let meta = std::fs::metadata(&candidate).ok()?;
            (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(candidate)
        })
}

/// `1.4.4`, `1.4.4-canary.3+abc` or `bun 1.4.4` as (major, minor, patch).
pub fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let word = text
        .split_whitespace()
        .find(|w| w.starts_with(|c: char| c.is_ascii_digit()))?;
    let core = word.split(['-', '+']).next()?;
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    Some((
        parts.next()??,
        parts.next()??,
        parts.next().flatten().unwrap_or(0),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn reads_the_path_between_markers_despite_noise() {
        let out = format!("Welcome!\n{START}/home/u/.bun/bin:/usr/bin{END}bye");
        assert_eq!(extract(&out).as_deref(), Some("/home/u/.bun/bin:/usr/bin"));
        assert_eq!(extract(&format!("{START}{END}")), None);
        assert_eq!(extract("no markers"), None);
        assert_eq!(extract(&format!("{START}/usr/bin")), None);
    }

    #[test]
    fn asks_a_real_login_shell() {
        let base = env(&[("HOME", "/nonexistent-home"), ("PATH", "/usr/bin:/bin")]);
        let path = login_shell_path(Path::new("/bin/sh"), &base, Duration::from_secs(5))
            .expect("sh prints its PATH");
        assert!(path.contains("/bin"));
        // A shell that prints nothing gives no PATH.
        assert_eq!(
            login_shell_path(Path::new("/bin/false"), &base, Duration::from_secs(5)),
            None
        );
        // A shell whose startup never finishes is abandoned at the timeout.
        let dir = std::env::temp_dir().join(format!("epu-hang-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let hang = dir.join("hang.sh");
        std::fs::write(&hang, "#!/bin/sh\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&hang, std::fs::Permissions::from_mode(0o755)).unwrap();
        let started = Instant::now();
        assert_eq!(login_shell_path(&hang, &base, Duration::from_secs(1)), None);
        assert!(started.elapsed() < Duration::from_secs(3));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn fallback_adds_the_usual_install_folders_once() {
        let home = Path::new("/home/u");
        assert_eq!(
            fallback_path(Some("/usr/bin:/home/u/.local/bin"), Some(home)),
            "/usr/bin:/home/u/.local/bin:/home/u/.bun/bin:/home/u/.foundry/bin"
        );
        assert_eq!(fallback_path(None, None), "/usr/local/bin:/usr/bin:/bin");
    }

    #[test]
    fn appimage_variables_do_not_reach_the_daemon() {
        let base = scrubbed_env(env(&[
            ("APPDIR", "/tmp/.mount_epu123"),
            ("APPIMAGE", "/home/u/EPU.AppImage"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_epu123/usr/lib"),
            (
                "GDK_PIXBUF_MODULE_FILE",
                "/tmp/.mount_epu123/usr/lib/loaders.cache",
            ),
            ("HOME", "/home/u"),
            ("EPU_CHAIN_PORT", "4999"),
            ("PATH", "/tmp/.mount_epu123/usr/bin:/usr/bin"),
        ]));
        assert_eq!(
            base,
            env(&[("HOME", "/home/u"), ("EPU_CHAIN_PORT", "4999")])
        );
        let d = daemon_env(
            &base,
            "/home/u/.bun/bin:/usr/bin",
            Path::new("/opt/epu/app"),
        );
        assert_eq!(get(&d, "PATH"), Some("/home/u/.bun/bin:/usr/bin"));
        assert_eq!(get(&d, "EPU_CHAIN_ASSETS_DIR"), Some("/opt/epu/app"));
        assert_eq!(get(&d, "EPU_CHAIN_PORT"), Some("4999"));
        // Outside an AppImage nothing is removed.
        let plain = env(&[("LD_LIBRARY_PATH", "/opt/lib"), ("HOME", "/home/u")]);
        assert_eq!(scrubbed_env(plain.clone()), plain);
    }

    #[test]
    fn finds_executables_and_skips_relative_entries() {
        let dir = std::env::temp_dir().join(format!("epu-find-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("bun");
        std::fs::write(&exe, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o644)).unwrap();
        let path = format!(".:{}", dir.display());
        assert_eq!(find_program("bun", &path), None, "not executable");
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(find_program("bun", &path), Some(exe));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parses_bun_versions() {
        assert_eq!(parse_version("1.4.4\n"), Some((1, 4, 4)));
        assert_eq!(parse_version("1.5.0-canary.3+abc"), Some((1, 5, 0)));
        assert_eq!(parse_version("bun 1.4"), Some((1, 4, 0)));
        assert_eq!(parse_version("nonsense"), None);
        assert!(parse_version("1.4.3").unwrap() < (1, 4, 4));
    }
}
