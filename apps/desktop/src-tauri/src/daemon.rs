//! Start the Daemon, or use one this user already runs, and stop the one this app started.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::http;
use crate::path_env;
use crate::ports::{self, PortUse};

pub const DEFAULT_PORT: u16 = 4870;
/// The Bun the app ships to run the Daemon. Tauri installs this sidecar next to the app's own
/// binary, under a name of its own so it never stands in for a `bun` the user installed.
pub const BUN: &str = "epu-chain-bun";
const READY_TIMEOUT: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(200);
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const SHELL_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the Daemon gets after SIGTERM to stop conversations, seal the wallet and close.
const STOP_GRACE: Duration = Duration::from_secs(5);
const TAIL_BYTES: u64 = 4000;
/// How often the app checks that a Daemon it did not start still holds the port.
const WATCH: Duration = Duration::from_secs(1);

/// Why the Daemon is not available, shown on the loading page.
#[derive(Debug)]
pub struct StartError {
    pub title: String,
    pub detail: String,
    pub log: Option<PathBuf>,
}

impl StartError {
    fn new(title: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            title: title.into(),
            detail: detail.into(),
            log: None,
        }
    }

    fn with_log(mut self, log: &Path) -> Self {
        self.log = Some(log.to_path_buf());
        self
    }

    /// The JSON the loading page reads. The log tail carries no Secrets (the Daemon never logs
    /// them), so it is shown to help diagnose a failed start.
    pub fn to_json(&self) -> Value {
        json!({
            "title": self.title,
            "detail": self.detail,
            "log": self.log.as_ref().map(|p| p.display().to_string()),
            "tail": self.log.as_deref().and_then(tail),
        })
    }
}

/// `EPU_CHAIN_PORT`, as the Daemon reads it.
pub fn port_from_env(value: Option<&str>) -> Result<u16, StartError> {
    match value {
        None | Some("") => Ok(DEFAULT_PORT),
        Some(v) => v.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| {
            StartError::new(
                "EPU_CHAIN_PORT is not a port number",
                format!("It is set to {v:?}."),
            )
        }),
    }
}

pub enum Started {
    /// A Daemon this user already runs. It is left running when the app quits.
    Attached,
    /// A Daemon this app started. It is stopped when the app quits.
    Owned(Owned),
}

pub struct Owned {
    child: Child,
    log: PathBuf,
}

/// Find or start the Daemon serving `127.0.0.1:<port>`, from the bundled assets.
pub fn start(assets: &Path, port: u16) -> Result<Started, StartError> {
    match ports::classify(&listeners(port)?, current_uid()) {
        PortUse::Foreign(uid) => {
            return Err(StartError::new(
                format!("Port {port} is in use by another user"),
                format!(
                    "Another account on this computer (uid {uid}) is listening on 127.0.0.1:{port}. \
                     The app will not load it, because a look-alike page could collect your wallet \
                     password. Stop that program, or set EPU_CHAIN_PORT to a free port."
                ),
            ));
        }
        PortUse::Ours => {
            return match http::status(port, PROBE_TIMEOUT) {
                Ok(v) if http::looks_like_daemon(&v) => Ok(Started::Attached),
                _ => Err(StartError::new(
                    format!("Port {port} is in use"),
                    format!(
                        "A program of yours is listening on 127.0.0.1:{port}, and it is not the \
                         app's daemon. Stop it, or set EPU_CHAIN_PORT to a free port."
                    ),
                )),
            };
        }
        PortUse::Free => {}
    }

    let daemon_js = assets.join("daemon.js");
    if !daemon_js.is_file() {
        return Err(StartError::new(
            "The app's files are incomplete",
            format!("{} is missing. Reinstall the app.", daemon_js.display()),
        ));
    }

    let exe = std::env::current_exe().map_err(|e| {
        StartError::new(
            "The app's files are incomplete",
            format!("Finding the app's own path failed: {e}"),
        )
    })?;
    let bun = sidecar(&exe);
    check_bun(&bun)?;

    // The Daemon gets the user's login PATH, where the Harness CLIs live.
    let base = path_env::scrubbed_env(std::env::vars());
    let home = path_env::home_dir(&base);
    let path = path_env::user_shell(&base)
        .and_then(|shell| path_env::login_shell_path(&shell, &base, SHELL_TIMEOUT))
        .unwrap_or_else(|| path_env::fallback_path(path_env::get(&base, "PATH"), home.as_deref()));

    let log = log_path(&base, home.as_deref())?;
    let out = open_log(&log)?;
    let err = out.try_clone().map_err(|e| log_error(&log, &e))?;
    let mut cmd = Command::new(&bun);
    cmd.arg(&daemon_js)
        .current_dir(home.as_deref().unwrap_or(Path::new("/")))
        .env_clear()
        .envs(path_env::daemon_env(&base, &path, assets))
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(err);
    let parent = std::process::id() as libc::pid_t;
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        cmd.pre_exec(move || {
            // Stop the Daemon even if this app is killed. The signal follows the thread that
            // spawned the child, so the caller keeps that thread alive while the Daemon runs.
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::getppid() != parent {
                return Err(std::io::Error::other(
                    "the app exited while starting the daemon",
                ));
            }
            Ok(())
        });
    }
    let child = cmd.spawn().map_err(|e| {
        StartError::new(
            "The daemon could not start",
            format!("Running {} failed: {e}", bun.display()),
        )
    })?;
    let mut owned = Owned { child, log };
    owned.wait_ready(port)?;
    Ok(Started::Owned(owned))
}

impl Owned {
    fn wait_ready(&mut self, port: u16) -> Result<(), StartError> {
        let deadline = Instant::now() + READY_TIMEOUT;
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                return Err(StartError::new(
                    "The daemon could not start",
                    format!("It exited ({status}) before it was ready."),
                )
                .with_log(&self.log));
            }
            if http::status(port, PROBE_TIMEOUT).is_ok_and(|v| http::looks_like_daemon(&v)) {
                // The answer must come from this user's listener, which is the child just started.
                return match ports::classify(&listeners(port)?, current_uid()) {
                    PortUse::Ours => Ok(()),
                    _ => {
                        self.terminate();
                        Err(StartError::new(
                            format!("Port {port} was taken while the daemon started"),
                            "Another user's program is listening on the same port.",
                        ))
                    }
                };
            }
            if Instant::now() >= deadline {
                self.terminate();
                return Err(StartError::new(
                    "The daemon did not answer",
                    format!(
                        "It did not answer on 127.0.0.1:{port} within {} seconds.",
                        READY_TIMEOUT.as_secs()
                    ),
                )
                .with_log(&self.log));
            }
            std::thread::sleep(POLL);
        }
    }

    /// Wait until asked to stop, then stop the Daemon and acknowledge. Returns an error if the
    /// Daemon exits on its own first.
    pub fn supervise(mut self, stop: Receiver<Sender<()>>) -> Option<StartError> {
        loop {
            match stop.recv_timeout(Duration::from_millis(500)) {
                Ok(ack) => {
                    self.terminate();
                    let _ = ack.send(());
                    return None;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    self.terminate();
                    return None;
                }
                Err(RecvTimeoutError::Timeout) => {
                    if let Ok(Some(status)) = self.child.try_wait() {
                        return Some(
                            StartError::new(
                                "The daemon stopped",
                                format!("It exited ({status}). Close the app and open it again."),
                            )
                            .with_log(&self.log),
                        );
                    }
                }
            }
        }
    }

    /// SIGTERM, then SIGKILL if the Daemon has not exited within the grace period.
    fn terminate(&mut self) {
        if let Ok(Some(_)) = self.child.try_wait() {
            return;
        }
        // SAFETY: plain kill(2) on our own child's pid.
        unsafe {
            libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + STOP_GRACE;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Watch a Daemon this app did not start. It is not this app's child, so the app checks who holds
/// the port instead, and returns once the Daemon is gone or another user listens there. Otherwise
/// the open page would send its next requests, a password among them, to whatever listens next.
pub fn watch_attached(port: u16) -> StartError {
    loop {
        std::thread::sleep(WATCH);
        let now = match listeners(port) {
            Ok(owners) => ports::classify(&owners, current_uid()),
            Err(e) => return e,
        };
        if let Some(e) = attachment_lost(now, port) {
            return e;
        }
    }
}

fn attachment_lost(now: PortUse, port: u16) -> Option<StartError> {
    match now {
        PortUse::Ours => None,
        PortUse::Free => Some(StartError::new(
            "The daemon stopped",
            format!(
                "The daemon this app was using on 127.0.0.1:{port} is no longer running. Start it \
                 again, then reopen the app."
            ),
        )),
        PortUse::Foreign(uid) => Some(StartError::new(
            format!("Port {port} is in use by another user"),
            format!(
                "The daemon this app was using stopped, and another account on this computer \
                 (uid {uid}) is listening on 127.0.0.1:{port}. The app stopped showing it, because \
                 a look-alike page could collect your wallet password."
            ),
        )),
    }
}

fn current_uid() -> u32 {
    // SAFETY: getuid cannot fail.
    unsafe { libc::getuid() }
}

fn listeners(port: u16) -> Result<Vec<u32>, StartError> {
    ports::loopback_listeners(port).map_err(|e| {
        StartError::new(
            "Could not check the app's port",
            format!("Reading /proc/net/tcp failed: {e}"),
        )
    })
}

/// The app's Bun, next to the app's own binary: `/usr/bin` for the `.deb`, the mounted image's
/// `usr/bin` for the AppImage, and the build folder for `tauri dev`.
pub fn sidecar(exe: &Path) -> PathBuf {
    exe.with_file_name(BUN)
}

/// The bundled Bun is there and runs on this computer (a CPU it was not built for fails here).
fn check_bun(bun: &Path) -> Result<(), StartError> {
    let runnable =
        fs::metadata(bun).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0);
    if !runnable {
        return Err(StartError::new(
            "The app's files are incomplete",
            format!(
                "{} is missing or not executable. Reinstall the app.",
                bun.display()
            ),
        ));
    }
    let out = Command::new(bun)
        .arg("--version")
        .env_clear()
        .stdin(Stdio::null())
        .output()
        .map_err(|e| {
            StartError::new(
                "The app's Bun could not run",
                format!("{}: {e}", bun.display()),
            )
        })?;
    if !out.status.success() {
        return Err(StartError::new(
            "The app's Bun could not run",
            format!(
                "{} --version failed ({}). {}",
                bun.display(),
                out.status,
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    Ok(())
}

/// `$XDG_STATE_HOME/epu-chain-agent/desktop-daemon.log`, in a folder only this user can read.
fn log_path(base: &[(String, String)], home: Option<&Path>) -> Result<PathBuf, StartError> {
    let state = match path_env::get(base, "XDG_STATE_HOME").filter(|s| s.starts_with('/')) {
        Some(dir) => PathBuf::from(dir),
        None => home
            .ok_or_else(|| {
                StartError::new("No home folder", "Neither HOME nor XDG_STATE_HOME is set.")
            })?
            .join(".local/state"),
    };
    let dir = state.join("epu-chain-agent");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(|e| log_error(&dir, &e))?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| log_error(&dir, &e))?;
    Ok(dir.join("desktop-daemon.log"))
}

/// The log is replaced at each start.
fn open_log(log: &Path) -> Result<File, StartError> {
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(log)
        .map_err(|e| log_error(log, &e))?;
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|e| log_error(log, &e))?;
    Ok(file)
}

fn log_error(path: &Path, e: &std::io::Error) -> StartError {
    StartError::new(
        "Could not write the daemon's log",
        format!("{}: {e}", path.display()),
    )
}

/// The last few lines of the log.
pub fn tail(log: &Path) -> Option<String> {
    let mut file = File::open(log).ok()?;
    let len = file.metadata().ok()?.len();
    let from = len.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    // Start at a whole line when the read began mid-file.
    let text = if from > 0 {
        text.split_once('\n').map_or("", |(_, rest)| rest)
    } else {
        &text
    };
    let text = text.trim_end();
    (!text.is_empty()).then(|| text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_port_like_the_daemon() {
        assert_eq!(port_from_env(None).unwrap(), 4870);
        assert_eq!(port_from_env(Some("")).unwrap(), 4870);
        assert_eq!(port_from_env(Some("4999")).unwrap(), 4999);
        for bad in ["0", "70000", "48a", "-1"] {
            assert!(port_from_env(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_log_tail_starts_on_a_whole_line() {
        let dir = std::env::temp_dir().join(format!("epu-tail-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("d.log");
        fs::write(&log, "first\nsecond\n").unwrap();
        assert_eq!(tail(&log).as_deref(), Some("first\nsecond"));
        let long: String = (0..2000).map(|i| format!("line {i}\n")).collect();
        fs::write(&log, &long).unwrap();
        let t = tail(&log).unwrap();
        assert!(t.starts_with("line ") && t.ends_with("line 1999"));
        assert!(t.len() <= TAIL_BYTES as usize);
        fs::write(&log, "").unwrap();
        assert_eq!(tail(&log), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_attached_daemon_is_dropped_once_it_no_longer_holds_the_port() {
        assert!(attachment_lost(PortUse::Ours, 4870).is_none());
        let stopped = attachment_lost(PortUse::Free, 4870).unwrap();
        assert_eq!(stopped.title, "The daemon stopped");
        let taken = attachment_lost(PortUse::Foreign(1001), 4870).unwrap();
        assert_eq!(taken.title, "Port 4870 is in use by another user");
        assert!(taken.detail.contains("uid 1001"));
    }

    #[test]
    fn the_error_page_gets_title_detail_and_log() {
        let e = StartError::new("The app's Bun could not run", "reinstall")
            .with_log(Path::new("/nonexistent/x.log"));
        assert_eq!(
            e.to_json(),
            json!({ "title": "The app's Bun could not run", "detail": "reinstall", "log": "/nonexistent/x.log", "tail": null })
        );
    }

    #[test]
    fn the_bundled_bun_sits_next_to_the_app() {
        assert_eq!(
            sidecar(Path::new("/usr/bin/epu-chain-desktop")),
            Path::new("/usr/bin/epu-chain-bun")
        );
        assert_eq!(
            sidecar(Path::new("/tmp/.mount_EPU/usr/bin/epu-chain-desktop")),
            Path::new("/tmp/.mount_EPU/usr/bin/epu-chain-bun")
        );
    }

    #[test]
    fn the_bundled_bun_must_be_there_and_run() {
        let dir = std::env::temp_dir().join(format!("epu-bun-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let bun = dir.join(BUN);
        assert_eq!(
            check_bun(&bun).unwrap_err().title,
            "The app's files are incomplete"
        );

        fs::write(&bun, "#!/bin/sh\necho 1.4.4\n").unwrap();
        fs::set_permissions(&bun, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            check_bun(&bun).unwrap_err().title,
            "The app's files are incomplete"
        );

        fs::set_permissions(&bun, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(check_bun(&bun).is_ok());

        fs::write(
            &bun,
            "#!/bin/sh\necho 'Illegal instruction' >&2\nexit 132\n",
        )
        .unwrap();
        let e = check_bun(&bun).unwrap_err();
        assert_eq!(e.title, "The app's Bun could not run");
        assert!(e.detail.contains("Illegal instruction"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
