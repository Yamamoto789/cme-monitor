//! The built program and the Finder launchers, run in temporary folders without any network.
//! `start`, `stop` and `status` are not run here, because they would ask the real launchd.
use std::fs::{self, File};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output};
use std::thread::sleep;
use std::time::Duration;

use rusqlite::Connection;
use tempfile::TempDir;

const LAUNCHERS: [(&str, &str); 4] = [
    ("開始背景錄製", "start"),
    ("背景錄製狀態", "status"),
    ("匯出背景錄製", "export"),
    ("停止背景錄製", "stop"),
];

fn executable(path: &Path, body: impl AsRef<[u8]>) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A copy of the project layout, so exports never reach the real folder.
fn project(dir: &Path, program: impl AsRef<[u8]>) -> PathBuf {
    let path = dir.join("recorder/native/target/release/cme-recorder");
    executable(&path, program);
    fs::write(dir.join("recorder/native/Cargo.toml"), "").unwrap();
    path
}

fn text(output: &Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout.clone())
        .unwrap()
        .trim()
        .to_owned()
}

#[test]
fn copied_program_exports_to_its_project() {
    let (dir, home) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let program = project(
        dir.path(),
        fs::read(env!("CARGO_BIN_EXE_cme-recorder")).unwrap(),
    );
    let run = |args: &[&str]| {
        Command::new(&program)
            .args(args)
            .env("HOME", home.path())
            .current_dir("/")
            .output()
            .unwrap()
    };
    assert!(text(&run(&["version"])).starts_with("cme-recorder "));
    assert_eq!(run(&[]).status.code(), Some(2));
    assert_eq!(run(&["unknown"]).status.code(), Some(2));
    let missing = run(&["export"]);
    assert_eq!(missing.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&missing.stderr).contains("操作失敗 · 找不到錄製庫"));

    let root = home.path().join("Library/Application Support/CME Monitor");
    fs::create_dir_all(&root).unwrap();
    let db = Connection::open(root.join("recordings.sqlite3")).unwrap();
    db.execute_batch(
        "CREATE TABLE trades(symbol TEXT, id INTEGER, ms INTEGER, exact REAL, signed INTEGER, PRIMARY KEY (symbol,id)) WITHOUT ROWID;
         CREATE TABLE frames(symbol TEXT, ms INTEGER, body BLOB, PRIMARY KEY (symbol,ms)) WITHOUT ROWID;
         INSERT INTO trades VALUES('BTCUSDT',1,1798462861000,9.5,3);",
    ).unwrap();
    let output = run(&[
        "export",
        "--from-utc",
        "2026-12-28T13:00:00",
        "--to-utc",
        "2026-12-28T14:00:00",
    ]);
    if String::from_utf8_lossy(&output.stderr).contains("5 GiB") {
        return; // The disk running these tests is too full to export.
    }
    let path = PathBuf::from(text(&output));
    assert_eq!(path.parent().unwrap(), dir.path().join("背景錄製匯出"));
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn full_archive_pauses_without_connecting_and_sigterm_stops() {
    let dir = TempDir::new().unwrap();
    // A sparse 1 GiB file reaches the quota, so the daemon never opens a connection.
    File::create(dir.path().join("recordings.sqlite3.filler"))
        .unwrap()
        .set_len(1 << 30)
        .unwrap();
    let daemon = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_cme-recorder"));
        command.arg("daemon").current_dir(dir.path());
        command
    };
    let status = dir.path().join("status.json");
    let mut first = Daemon(daemon().spawn().unwrap());
    for _ in 0..3000 {
        if status.exists() {
            break;
        }
        sleep(Duration::from_millis(10));
    }
    let report = fs::read_to_string(&status).unwrap();
    assert!(
        report.contains("已暫停") && report.contains(&format!("\"pid\":{}", first.0.id())),
        "{report}"
    );
    assert_eq!(
        fs::metadata(&status).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let second = daemon().output().unwrap();
    assert_eq!(second.status.code(), Some(1), "one recorder per folder");

    assert!(Command::new("/bin/kill")
        .arg(first.0.id().to_string())
        .status()
        .unwrap()
        .success());
    assert!(first.0.wait().unwrap().success());
    assert!(fs::read_to_string(&status).unwrap().contains("已停止"));
    assert!(!dir.path().join("recordings.sqlite3").exists());
}

#[test]
fn launchers_run_the_native_program() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let dir = TempDir::new().unwrap();
    project(dir.path(), "#!/bin/sh\necho \"ran $*\"\n");
    executable(
        &dir.path().join("bin/open"),
        "#!/bin/sh\necho \"open $*\"\n",
    );
    let path = format!("{}:/usr/bin:/bin", dir.path().join("bin").display());
    for (name, action) in LAUNCHERS {
        let file = format!("{name}.command");
        let script = fs::read_to_string(root.join(&file)).unwrap();
        assert!(!script.contains("python"), "{file}");
        assert_eq!(
            fs::metadata(root.join(&file)).unwrap().permissions().mode() & 0o111,
            0o111,
            "{file}"
        );
        let copy = dir.path().join(&file);
        executable(&copy, script);
        let output = text(
            &Command::new(&copy)
                .env("PATH", &path)
                .current_dir("/")
                .output()
                .unwrap(),
        );
        assert!(
            output.contains(&format!("ran {action}")),
            "{file}: {output}"
        );
        assert_eq!(
            output.contains(&format!("open -R ran {action}")),
            action == "export",
            "{file}"
        );
    }

    // A missing build is compiled first, with the project's toolchain.
    fs::remove_file(
        dir.path()
            .join("recorder/native/target/release/cme-recorder"),
    )
    .unwrap();
    executable(&dir.path().join("recorder/native/cargo.sh"),
        "#!/bin/sh\necho \"cargo $*\"\nprintf '#!/bin/sh\\necho built $*\\n' > \"$(dirname \"$0\")/target/release/cme-recorder\"\nchmod +x \"$(dirname \"$0\")/target/release/cme-recorder\"\n");
    let output = text(
        &Command::new(dir.path().join("背景錄製狀態.command"))
            .env("PATH", &path)
            .output()
            .unwrap(),
    );
    assert_eq!(output, "cargo build --release --locked\nbuilt status");
}
