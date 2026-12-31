#![forbid(unsafe_code)]

#[allow(dead_code, clippy::all)]
mod pb {
    include!(concat!(env!("OUT_DIR"), "/rti.rs"));
}
mod dom;
mod feed;
mod fixture;
mod mbo;
mod network;
mod probe;
mod server;
mod tape;
use clap::{Parser, ValueEnum};
use std::{io::Write, process::Command, time::SystemTime};
type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "行情格式錯誤";
fn now() -> f64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
fn launch(path: &str) -> Result<()> {
    if Command::new("/usr/bin/open")
        .arg(path)
        .status()
        .is_ok_and(|v| v.success())
    {
        Ok(())
    } else {
        Err("無法開啟本機頁面")
    }
}
#[derive(Clone, Copy, ValueEnum, PartialEq)]
enum Mode {
    Atas,
    Live,
    Probe,
    Discover,
    Dom,
    UiTest,
    Replay,
    Verify,
    /// Rebuild the recorded book at --at without starting the local page.
    Seek,
    DemoTape,
    DemoFrames,
    Bench,
}
#[derive(Clone, Copy, ValueEnum, PartialEq)]
enum Login {
    Test,
    Paper,
}
#[derive(Parser)]
struct Args {
    #[arg(value_enum)]
    mode: Mode,
    /// Run the local ATAS comparison in a disposable browser, printing aggregates only.
    #[arg(long)]
    audit: bool,
    /// Observe consecutive, non-overlapping ATAS audit windows for this many wall seconds.
    #[arg(long, requires = "audit")]
    session_seconds: Option<u64>,
    #[arg(long)]
    record: Option<std::path::PathBuf>,
    #[arg(long)]
    file: Option<std::path::PathBuf>,
    /// Unix seconds, Unix milliseconds, or +seconds from the start of the recording.
    #[arg(long)]
    at: Option<String>,
    #[arg(long, value_enum, default_value = "test")]
    login: Login,
    #[arg(long, default_value = "")]
    host: String,
    #[arg(long, default_value = "")]
    app: String,
    #[arg(long, default_value = "")]
    contract: String,
    #[arg(long, default_value = "NQ",value_parser=["NQ","ES"])]
    atas_root: String,
    #[arg(long, default_value_t = 0)]
    levels: usize,
    #[arg(long, default_value_t = 60)]
    seconds: u64,
    #[arg(long, default_value_t = 1_000_000)]
    count: usize,
}
impl Args {
    fn system(&self) -> &'static str {
        if matches!(self.mode, Mode::Replay | Mode::Verify | Mode::Seek) || self.file.is_some() {
            return "本機回放";
        }
        if self.mode == Mode::Atas {
            return "ATAS X";
        }
        match self.login {
            Login::Test => "Rithmic Test",
            Login::Paper => "Rithmic Paper Trading",
        }
    }
    fn validate(&mut self) -> Result<()> {
        if self.audit && (self.mode != Mode::Atas || !(1..=900).contains(&self.seconds)) {
            return Err("--audit 僅供本機 ATAS 比對，計分時間為 1 至 900 秒");
        }
        if let Some(duration) = self.session_seconds {
            if !self.audit
                || !(10..=600).contains(&self.seconds)
                || !(self.seconds + 130..=100_800).contains(&duration)
            {
                return Err("連續比對每段 10 至 600 秒，總時間須另留 130 秒暖機，最長 28 小時");
            }
        }
        if self.login == Login::Paper
            && (self.host.is_empty() || self.app.trim().is_empty() || self.mode != Mode::Live)
        {
            return Err("Paper Trading 限獲准的主機與應用程式名稱");
        }
        if self.mode == Mode::Atas {
            self.contract = self.contract.trim().to_ascii_uppercase();
            if !contract(&self.contract, 2) || self.levels != 0 {
                return Err("請指定 ATAS X 圖表合約月份，例如 --contract H7，深度由圖表決定");
            }
            return Ok(());
        }
        if self.host.is_empty() {
            self.host = "rituz00100.rithmic.com".into();
        }
        if self.app.is_empty() {
            self.app = "CME Monitor".into();
        }
        network::endpoint(&self.host)?;
        self.contract = self.contract.trim().to_ascii_uppercase();
        if self.levels > 500 || !(1..=300).contains(&self.seconds) {
            return Err("深度或時間超出範圍");
        }
        if (self.mode == Mode::Live || !self.contract.is_empty()) && !contract(&self.contract, 2) {
            return Err("季度合約月份格式錯誤");
        }
        Ok(())
    }
}
fn contract(s: &str, digits: usize) -> bool {
    (2..=digits + 1).contains(&s.len())
        && matches!(s.as_bytes()[0], b'H' | b'M' | b'U' | b'Z')
        && s.as_bytes()[1..].iter().all(u8::is_ascii_digit)
}
async fn run(mut args: Args) -> Result<u8> {
    if args.record.is_some() && !matches!(args.mode, Mode::Live | Mode::UiTest) {
        return Err("--record 僅供行情錄製");
    }
    if args.file.is_some()
        && (!matches!(
            args.mode,
            Mode::Replay | Mode::Verify | Mode::Seek | Mode::DemoTape | Mode::UiTest
        ) || args.record.is_some())
    {
        return Err("錄製與回放請分開執行");
    }
    if matches!(
        args.mode,
        Mode::Replay | Mode::Verify | Mode::Seek | Mode::DemoTape
    ) && args.file.is_none()
    {
        return Err("請使用 --file 指定檔案");
    }
    if (args.mode == Mode::Seek) != args.at.is_some() {
        return Err("seek 需要 --at 指定時間，其他模式不使用 --at");
    }
    if args.mode == Mode::Live && args.contract.is_empty() {
        print!("ES / NQ 合約月份（例如 H7） ");
        std::io::stdout().flush().map_err(|_| INVALID)?;
        std::io::stdin()
            .read_line(&mut args.contract)
            .map_err(|_| INVALID)?;
    }
    args.validate()?;
    match args.mode {
        Mode::Bench => return fixture::bench(args.count).map(|_| 0),
        Mode::DemoFrames => return fixture::demo_frames().map(|_| 0),
        Mode::Dom => return dom::run().await.map(|_| 0),
        Mode::Verify => return tape::verify(args.file.as_deref().unwrap()).map(|_| 0),
        Mode::Seek => {
            return tape::locate(
                args.file.as_deref().unwrap(),
                args.at.as_deref().unwrap_or_default(),
            )
            .map(|_| 0)
        }
        Mode::DemoTape => {
            let path = args.file.as_deref().unwrap();
            let mut f = feed::Feed(
                Default::default(),
                Some(tape::Recorder::new(path, "H7", 40)?),
            );
            fixture::populate(&mut f)?;
            fixture::pulse(&mut f)?;
            f.1.take().unwrap().finish()?;
            return tape::verify(path).map(|_| 0);
        }
        Mode::UiTest | Mode::Replay | Mode::Live | Mode::Atas => {
            let html = std::fs::read_to_string(".local-data/rithmic.html")
                .map_err(|_| "請先建置 TypeScript 介面")?;
            let login = if args.mode == Mode::Atas {
                None
            } else if args.mode != Mode::Live {
                args.contract = "H7".into();
                args.levels = 40;
                None
            } else {
                network::discover(&args).await?;
                println!("{} · Rust · 僅讀取 CME 行情", args.system());
                Some(network::credentials(&args)?)
            };
            server::serve(args, login, html).await?;
        }
        Mode::Discover | Mode::Probe => {
            network::discover(&args).await?;
            println!("{} 可用", args.system());
            if args.mode == Mode::Probe {
                let (mut ws, period) = network::login(&args, &network::credentials(&args)?).await?;
                let result = probe::sample(&args, &mut ws, period).await;
                network::logout(&mut ws).await;
                if !result? {
                    return Ok(3);
                }
            }
        }
    }
    Ok(0)
}
#[tokio::main(worker_threads = 2)]
async fn main() -> std::process::ExitCode {
    match run(Args::parse()).await {
        Ok(code) => code.into(),
        Err(e) => {
            eprintln!("{e}");
            2.into()
        }
    }
}

#[cfg(test)]
mod tests;
