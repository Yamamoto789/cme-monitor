//! Install, stop and inspect the current user's LaunchAgent.
use std::fmt::Write as _;
use std::fs::{self, DirBuilder, File};
use std::io::{ErrorKind, Write as _};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{Local, TimeZone};
use plist::{Dictionary, Value};
use tempfile::NamedTempFile;

use crate::error::{Error, Result};
use crate::recorder::{Report, GIB, STATUS};

const LABEL: &str = "local.cme-monitor.recorder";
const BINARY: &str = "cme-recorder";
const MARKER: &str = ".cme-recorder";
const STALE_SECONDS: u64 = 45;

pub struct Manager {
    root: PathBuf,
    plist: PathBuf,
    launchctl: PathBuf,
    domain: String,
    poll: Duration,
}

struct Service {
    state: Option<String>,
    pid: Option<String>,
    legacy: bool,
}

impl Manager {
    pub fn new(home: &Path) -> Self {
        Self {
            root: root(home),
            plist: home
                .join("Library/LaunchAgents")
                .join(format!("{LABEL}.plist")),
            launchctl: "/bin/launchctl".into(),
            domain: format!("gui/{}", rustix::process::getuid().as_raw()),
            poll: Duration::from_millis(500),
        }
    }

    fn runtime(&self) -> PathBuf {
        self.root.join("runtime")
    }

    fn binary(&self) -> PathBuf {
        self.runtime().join(BINARY)
    }

    /// Entry point installed by the Python version of this recorder.
    fn legacy_script(&self) -> PathBuf {
        self.runtime().join("daemon.py")
    }

    fn target(&self) -> String {
        format!("{}/{LABEL}", self.domain)
    }

    fn service(&self) -> Result<Option<Service>> {
        let output = Command::new(&self.launchctl)
            .args(["print", &self.target()])
            .output()?;
        if !output.status.success() {
            if String::from_utf8_lossy(&output.stderr).contains("Could not find service") {
                return Ok(None);
            }
            return Err(Error::new("無法查詢目前使用者的 launchd 服務"));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mentions = |path: PathBuf| text.contains(&*path.to_string_lossy());
        let legacy = mentions(self.legacy_script());
        if !mentions(self.plist.clone()) || !(legacy || mentions(self.binary())) {
            return Err(Error::new("同名服務不屬於本錄製器，已取消操作"));
        }
        let field = |name: &str| {
            let prefix = format!("\t{name} = ");
            text.lines()
                .find_map(|line| line.strip_prefix(&prefix))
                .map(str::to_owned)
        };
        Ok(Some(Service {
            state: field("state"),
            pid: field("pid"),
            legacy,
        }))
    }

    fn launchctl(&self, action: &str, args: &[&str]) -> Result<()> {
        let output = Command::new(&self.launchctl)
            .arg(action)
            .args(args)
            .output()?;
        if output.status.success() {
            return Ok(());
        }
        let detail = String::from_utf8_lossy(&output.stderr);
        Err(Error::new(format!(
            "launchctl {action} 失敗（{}）{}",
            output.status,
            detail.trim()
        )))
    }

    fn check_owner(&self) -> Result<()> {
        if [&self.plist, &self.root, &self.runtime()]
            .iter()
            .any(|path| path.is_symlink())
        {
            return Err(Error::new("安裝路徑異常"));
        }
        if self.plist.exists() {
            let config = Value::from_file(&self.plist)?;
            let config = config.as_dictionary();
            let label = config.and_then(|c| c.get("Label")?.as_string());
            let arguments = config.and_then(|c| c.get("ProgramArguments")?.as_array());
            let ours = [self.binary(), self.legacy_script()];
            let owned = arguments.is_some_and(|arguments| {
                arguments
                    .iter()
                    .filter_map(Value::as_string)
                    .any(|arg| ours.iter().any(|path| path == Path::new(arg)))
            });
            if label != Some(LABEL) || !owned {
                return Err(Error::new("保留既有同名設定，未變更"));
            }
        }
        Ok(())
    }

    fn read_report(&self) -> Result<Option<Report>> {
        match fs::read(self.root.join(STATUS)) {
            Ok(body) => Ok(Some(serde_json::from_slice(&body)?)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn status(&self) -> Result<String> {
        let job = self.service()?;
        let mut out = String::new();
        let installed = if self.plist.exists() {
            "已設定"
        } else {
            "未設定"
        };
        let _ = writeln!(out, "登入自啟 {installed}");
        match &job {
            None => out.push_str("服務未載入\n"),
            Some(job) => {
                let state = job.state.as_deref().unwrap_or("未知");
                let _ = writeln!(
                    out,
                    "服務 {state} · PID {}",
                    job.pid.as_deref().unwrap_or("—")
                );
                if job.legacy {
                    out.push_str("目前仍是舊版 Python 服務。要換用 Rust 版，請先停止再開始\n");
                }
            }
        }
        let Some(row) = self.read_report()? else {
            out.push_str("尚未收到錄製狀態\n");
            return Ok(out);
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0.0, |d| d.as_secs_f64());
        let age = (now - row.at).max(0.0) as u64;
        let current =
            job.and_then(|job| job.pid) == Some(row.pid.to_string()) && age <= STALE_SECONDS;
        let title = if current {
            "目前狀態"
        } else {
            "上次紀錄"
        };
        let _ = writeln!(out, "{title} {} {} · {age} 秒前", row.state, row.reason);
        for (symbol, info) in &row.feeds {
            let frame = info
                .frame_ms
                .filter(|ms| *ms > 0)
                .and_then(|ms| Local.timestamp_millis_opt(ms).single())
                .map_or("—".to_owned(), |time| {
                    time.format("%m-%d %H:%M:%S").to_string()
                });
            let _ = writeln!(
                out,
                "{symbol} {} · 本次新增 {} 筆 / {} 幀 · 最後深度（本機） {frame}",
                info.message, info.trades, info.frames
            );
        }
        let _ = writeln!(
            out,
            "錄製庫 {:.1} / 1024 MiB · 可用 {:.2} GiB",
            row.used as f64 / (1 << 20) as f64,
            row.free as f64 / GIB as f64
        );
        let _ = writeln!(out, "{}", self.root.display());
        Ok(out)
    }

    /// Copy `source` out of the project, so the background process never reads the desktop.
    fn install(&self, source: &Path) -> Result<()> {
        let stage = tempfile::Builder::new()
            .prefix(".stage-")
            .tempdir_in(&self.root)?;
        let (new, old) = (stage.path().join("new"), stage.path().join("old"));
        fs::create_dir(&new)?;
        let binary = new.join(BINARY);
        File::options()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&binary)?
            .write_all(&fs::read(source)?)?;
        File::create(new.join(MARKER))?;
        if !Command::new(&binary)
            .arg("version")
            .output()?
            .status
            .success()
        {
            return Err(Error::new("錄製程式無法執行"));
        }
        let runtime = self.runtime();
        if runtime.exists() {
            if !runtime.join(MARKER).is_file() {
                return Err(Error::new("保留既有 runtime 目錄，未變更"));
            }
            fs::rename(&runtime, &old)?;
        }
        if let Err(error) = fs::rename(&new, &runtime) {
            if old.exists() {
                fs::rename(&old, &runtime)?;
            }
            return Err(error.into());
        }
        Ok(())
    }

    fn write_plist(&self) -> Result<()> {
        let path = |path: &Path| Value::from(path.to_string_lossy().into_owned());
        let config: Dictionary = [
            ("Label", LABEL.into()),
            (
                "ProgramArguments",
                Value::Array(vec![path(&self.binary()), "daemon".into()]),
            ),
            ("WorkingDirectory", path(&self.root)),
            ("ProcessType", "Background".into()),
            ("RunAtLoad", true.into()),
            ("KeepAlive", true.into()),
            ("ThrottleInterval", 20.into()),
            ("ExitTimeOut", 20.into()),
            ("Umask", 0o077.into()),
        ]
        .into_iter()
        .map(|(key, value): (&str, Value)| (key.to_owned(), value))
        .collect();
        let parent = self
            .plist
            .parent()
            .ok_or_else(|| Error::new("安裝路徑異常"))?;
        fs::create_dir_all(parent)?;
        let mut tmp = NamedTempFile::new_in(parent)?;
        Value::Dictionary(config).to_writer_xml(&mut tmp)?;
        tmp.persist(&self.plist)?;
        Ok(())
    }

    /// True once the new process has reported, and is either recording both markets or paused.
    fn settled(&self) -> Result<bool> {
        let (Some(job), Some(row)) = (self.service()?, self.read_report()?) else {
            return Ok(false);
        };
        Ok(job.pid == Some(row.pid.to_string())
            && (!row.reason.is_empty() || row.feeds.values().all(|info| info.frames > 0)))
    }

    pub fn start(&self, source: &Path) -> Result<String> {
        self.check_owner()?;
        if self.service()?.is_some() {
            return self.status();
        }
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.root)?;
        self.install(source)?;
        self.write_plist()?;
        if let Err(error) =
            self.launchctl("bootstrap", &[&self.domain, &self.plist.to_string_lossy()])
        {
            if self.service()?.is_none() {
                self.remove_plist()?;
            }
            return Err(error);
        }
        for _ in 0..20 {
            sleep(self.poll);
            if self.settled()? {
                break;
            }
        }
        self.status()
    }

    fn remove_plist(&self) -> Result<()> {
        match fs::remove_file(&self.plist) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        }
    }

    pub fn stop(&self) -> Result<String> {
        self.check_owner()?;
        if self.service()?.is_some() {
            self.launchctl("bootout", &[&self.target()])?;
        }
        self.remove_plist()?;
        for _ in 0..45 {
            if self.service()?.is_none() {
                return Ok("背景錄製已停止，已取消登入自啟。保留本機錄製。\n".into());
            }
            sleep(self.poll);
        }
        Err(Error::new("服務仍在退出，請稍後查看狀態"))
    }
}

pub fn root(home: &Path) -> PathBuf {
    home.join("Library/Application Support/CME Monitor")
}

#[cfg(test)]
#[path = "manage_tests.rs"]
mod tests;
