//! Every test uses a temporary home and a fake launchctl. The user's service is never queried.
use std::os::unix::fs::PermissionsExt;

use serde_json::json;
use tempfile::TempDir;

use super::*;

struct Home {
    dir: TempDir,
    manager: Manager,
}

impl Home {
    fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let mut manager = Manager::new(dir.path());
        manager.launchctl = dir.path().join("launchctl");
        manager.poll = Duration::from_millis(1);
        let home = Self { dir, manager };
        // Loads the job as macOS would. "fail" makes bootstrap report an error.
        home.script("launchctl", r#"#!/bin/sh
cd "$(dirname "$0")"
echo "$1" >> calls
case "$1" in
print) if [ -f job ]; then cat job; else echo 'Could not find service "x" in domain for user' >&2; exit 113; fi ;;
bootstrap) if [ -f fail ]; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi; mv next job; [ ! -f report ] || mv report "Library/Application Support/CME Monitor/status.json" ;;
bootout) rm job ;;
esac
"#);
        home.script("source", "#!/bin/sh\n[ \"$1\" = version ]\n");
        home.write("next", &home.job(&home.manager.binary()));
        home
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn write(&self, name: &str, text: &str) {
        fs::write(self.path(name), text).unwrap();
    }

    fn script(&self, name: &str, text: &str) {
        self.write(name, text);
        fs::set_permissions(self.path(name), fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn job(&self, program: &Path) -> String {
        format!("gui/501/{LABEL} = {{\n\tactive count = 1\n\tpath = {}\n\tstate = running\n\n\targuments = {{\n\t\t{}\n\t}}\n\n\tpid = 4242\n\tspawn = {{\n\t\tstate = nested\n\t}}\n}}\n",
            self.manager.plist.display(), program.display())
    }

    fn report(&self, name: &Path, age: f64) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs_f64();
        let feed = json!({"message": "接收中", "trades": 3, "frames": 2, "state": "live", "tradeMs": 1, "frameMs": 1_798_462_861_000_i64});
        // Python wrote extra spaces and could omit the optional fields.
        let row = json!({"pid": 4242, "at": now - age, "state": "運行中", "used": 5 << 20, "free": 8 * GIB, "reason": "",
            "feeds": {"BTCUSDT": feed, "ETHUSDT": {"message": "接收中", "trades": 0, "frames": 1}}});
        fs::write(name, serde_json::to_string_pretty(&row).unwrap()).unwrap();
    }

    fn calls(&self) -> Vec<String> {
        let calls = fs::read_to_string(self.path("calls")).unwrap_or_default();
        calls
            .lines()
            .filter(|call| *call != "print")
            .map(str::to_owned)
            .collect()
    }

    fn start(&self) -> Result<String> {
        self.manager.start(&self.path("source"))
    }

    /// State left by the Python version, running or not.
    fn install_python(&self, running: bool) {
        fs::create_dir_all(self.manager.runtime()).unwrap();
        fs::write(self.manager.legacy_script(), "python").unwrap();
        File::create(self.manager.runtime().join(MARKER)).unwrap();
        fs::write(self.manager.root.join("recordings.sqlite3"), "archive").unwrap();
        let config: Dictionary = [
            ("Label".to_owned(), Value::from(LABEL)),
            (
                "ProgramArguments".to_owned(),
                Value::Array(vec![
                    "/opt/python3.13".into(),
                    "-IB".into(),
                    self.manager.legacy_script().to_str().unwrap().into(),
                ]),
            ),
        ]
        .into_iter()
        .collect();
        fs::create_dir_all(self.manager.plist.parent().unwrap()).unwrap();
        Value::Dictionary(config)
            .to_file_xml(&self.manager.plist)
            .unwrap();
        if running {
            self.write("job", &self.job(&self.manager.legacy_script()));
        }
    }
}

fn mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn install_status_and_stop() {
    let home = Home::new();
    let manager = &home.manager;
    assert_eq!(
        manager.status().unwrap(),
        "登入自啟 未設定\n服務未載入\n尚未收到錄製狀態\n"
    );
    home.report(&home.path("report"), 0.0);
    let text = home.start().unwrap();
    for part in [
        "登入自啟 已設定",
        "服務 running · PID 4242",
        "目前狀態 運行中",
        "BTCUSDT 接收中 · 本次新增 3 筆 / 2 幀",
        "ETHUSDT 接收中 · 本次新增 0 筆 / 1 幀 · 最後深度（本機） —",
        "錄製庫 5.0 / 1024 MiB · 可用 8.00 GiB",
    ] {
        assert!(text.contains(part), "{part}\n{text}");
    }
    assert!(!text.contains("Python"));
    assert_eq!(home.calls(), ["bootstrap"]);

    let config = Value::from_file(&manager.plist).unwrap();
    let config = config.as_dictionary().unwrap();
    let arguments: Vec<_> = config["ProgramArguments"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_string)
        .collect();
    assert_eq!(arguments, [manager.binary().to_str().unwrap(), "daemon"]);
    assert_eq!(
        config["WorkingDirectory"].as_string(),
        manager.root.to_str()
    );
    assert_eq!(config["Umask"].as_signed_integer(), Some(0o077));
    assert_eq!(
        (
            config["KeepAlive"].as_boolean(),
            config["RunAtLoad"].as_boolean()
        ),
        (Some(true), Some(true))
    );
    assert_eq!(
        (
            config["ThrottleInterval"].as_signed_integer(),
            config["ExitTimeOut"].as_signed_integer()
        ),
        (Some(20), Some(20))
    );
    assert_eq!(
        (
            mode(&manager.root),
            mode(&manager.binary()),
            mode(&manager.plist)
        ),
        (0o700, 0o700, 0o600)
    );
    let mut files: Vec<_> = fs::read_dir(&manager.root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    files.sort();
    assert_eq!(
        files,
        ["runtime", "status.json"],
        "no staging folder is left behind"
    );

    home.start().unwrap();
    assert_eq!(
        home.calls(),
        ["bootstrap"],
        "a running service is only reported"
    );
    home.report(&manager.root.join(STATUS), 46.0);
    assert!(manager.status().unwrap().contains("上次紀錄 運行中"));

    assert!(manager.stop().unwrap().contains("已停止"));
    assert_eq!(home.calls(), ["bootstrap", "bootout"]);
    assert!(!manager.plist.exists() && manager.binary().exists());
    manager.stop().unwrap();
    assert_eq!(
        home.calls(),
        ["bootstrap", "bootout"],
        "stopping twice is harmless"
    );
}

#[test]
fn python_service_is_recognised_and_replaced_after_a_stop() {
    let home = Home::new();
    home.install_python(true);
    assert!(home.start().unwrap().contains("舊版 Python 服務"));
    assert!(
        home.calls().is_empty(),
        "a running service is not replaced silently"
    );
    assert!(home.manager.legacy_script().exists());

    home.manager.stop().unwrap();
    home.report(&home.path("report"), 0.0);
    assert!(home.start().unwrap().contains("目前狀態"));
    assert!(!home.manager.legacy_script().exists() && home.manager.binary().exists());
    assert_eq!(
        fs::read(home.manager.root.join("recordings.sqlite3")).unwrap(),
        b"archive"
    );
}

#[test]
fn foreign_files_are_preserved() {
    let home = Home::new();
    let plist = home.manager.plist.clone();
    fs::create_dir_all(plist.parent().unwrap()).unwrap();
    let foreign: Dictionary = [("Label".to_owned(), Value::from("other"))]
        .into_iter()
        .collect();
    Value::Dictionary(foreign).to_file_binary(&plist).unwrap();
    let before = fs::read(&plist).unwrap();
    assert!(home
        .start()
        .unwrap_err()
        .message
        .contains("保留既有同名設定"));
    assert!(home.manager.stop().is_err());
    assert_eq!(fs::read(&plist).unwrap(), before);
    assert!(
        !home.path("calls").exists(),
        "launchctl is not asked about a foreign job"
    );
    fs::remove_file(&plist).unwrap();

    fs::create_dir_all(home.manager.runtime()).unwrap();
    fs::write(home.manager.runtime().join("mine"), "keep").unwrap();
    assert!(home
        .start()
        .unwrap_err()
        .message
        .contains("保留既有 runtime"));
    assert!(home.manager.runtime().join("mine").exists() && !plist.exists());
    fs::remove_dir_all(home.manager.runtime()).unwrap();

    home.write("job", &home.job(Path::new("/usr/bin/other")));
    for outcome in [home.start(), home.manager.stop(), home.manager.status()] {
        assert!(outcome.unwrap_err().message.contains("不屬於本錄製器"));
    }
    assert!(home.calls().is_empty());
}

#[test]
fn symlinked_folder_is_refused() {
    let home = Home::new();
    let elsewhere = home.path("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    fs::create_dir_all(home.manager.root.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &home.manager.root).unwrap();
    assert_eq!(home.start().unwrap_err().message, "安裝路徑異常");
    assert_eq!(fs::read_dir(elsewhere).unwrap().count(), 0);
}

#[test]
fn failed_start_leaves_no_login_item() {
    let home = Home::new();
    home.write("fail", "");
    let error = home.start().unwrap_err().message;
    assert!(
        error.contains("bootstrap") && error.contains("Input/output error"),
        "{error}"
    );
    assert!(!home.manager.plist.exists());

    home.script("source", "#!/bin/sh\nexit 1\n");
    assert_eq!(home.start().unwrap_err().message, "錄製程式無法執行");
    assert_eq!(home.calls(), ["bootstrap"]);
}
