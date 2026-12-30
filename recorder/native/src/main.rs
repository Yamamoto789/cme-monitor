//! Background recorder for macOS. See recorder/README.md.
mod error;
mod export;
mod feed;
mod manage;
mod net;
mod recorder;

use std::env;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use error::{Error, Result};
use manage::Manager;

const USAGE: &str =
    "用法 cme-recorder start | status | stop | export [--from-utc 時間] [--to-utc 時間]
時間格式 2026-12-28T13:00:00（UTC，含起點、不含終點）";

#[derive(Debug, Default, PartialEq)]
struct Args {
    action: String,
    from: Option<i64>,
    to: Option<i64>,
}

fn parse(args: impl IntoIterator<Item = String>) -> Option<Args> {
    let mut args = args.into_iter();
    let mut parsed = Args {
        action: args.next()?,
        ..Args::default()
    };
    while let Some(arg) = args.next() {
        let (name, value) = match arg.split_once('=') {
            Some((name, value)) => (name.to_owned(), value.to_owned()),
            None => (arg, args.next()?),
        };
        let time = Some(export::utc(&value)?);
        match name.as_str() {
            "--from-utc" if parsed.action == "export" => parsed.from = time,
            "--to-utc" if parsed.action == "export" => parsed.to = time,
            _ => return None,
        }
    }
    Some(parsed)
}

fn home() -> Result<PathBuf> {
    env::home_dir()
        .filter(|home| home.is_absolute())
        .ok_or_else(|| Error::new("找不到使用者目錄"))
}

/// The project holding this build, or the working directory for a binary moved elsewhere.
fn project(binary: &Path) -> Result<PathBuf> {
    match binary
        .ancestors()
        .find(|dir| dir.join("recorder/native/Cargo.toml").is_file())
    {
        Some(dir) => Ok(dir.to_owned()),
        None => Ok(env::current_dir()?),
    }
}

/// None means the action is unknown.
fn run(args: &Args) -> Result<Option<String>> {
    Ok(Some(match args.action.as_str() {
        "start" => Manager::new(&home()?).start(&env::current_exe()?)?,
        "status" => Manager::new(&home()?).status()?,
        "stop" => Manager::new(&home()?).stop()?,
        "export" => {
            let dest = project(&env::current_exe()?)?.join("背景錄製匯出");
            let path = export::export(
                &manage::root(&home()?),
                &dest,
                args.from,
                args.to,
                recorder::MIN_FREE,
            )?;
            format!("{}\n", path.display())
        }
        // Run by launchd with the data folder as the working directory.
        "daemon" => {
            recorder::main(env::current_dir()?)?;
            String::new()
        }
        "version" => format!("cme-recorder {}\n", env!("CARGO_PKG_VERSION")),
        _ => return Ok(None),
    }))
}

fn main() -> ExitCode {
    rustix::process::umask(rustix::fs::Mode::from_raw_mode(0o077));
    match parse(env::args().skip(1)).map(|args| run(&args)) {
        Some(Ok(Some(text))) => {
            print!("{text}");
            ExitCode::SUCCESS
        }
        Some(Err(error)) => {
            eprintln!("操作失敗 · {error}");
            ExitCode::FAILURE
        }
        Some(Ok(None)) | None => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Option<Args> {
        parse(line.split_whitespace().map(str::to_owned))
    }

    #[test]
    fn arguments() {
        let range =
            args("export --from-utc 2026-12-28T13:00:00 --to-utc=2026-12-28T14:00:00").unwrap();
        assert_eq!(
            (range.from, range.to),
            (Some(1_798_462_800_000), Some(1_798_466_400_000))
        );
        assert_eq!(args("status").unwrap().action, "status");
        for bad in [
            "",
            "export --from-utc",
            "export --from-utc yesterday",
            "stop --to-utc 2026-12-28T14:00:00",
            "export extra",
        ] {
            assert_eq!(args(bad), None, "{bad}");
        }
    }
}
