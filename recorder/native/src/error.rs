use std::fmt;

pub type Result<T> = std::result::Result<T, Error>;

/// `kind` is safe to publish in status.json. `message` is for the terminal.
#[derive(Debug)]
pub struct Error {
    pub kind: &'static str,
    pub message: String,
}

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            kind: "Runtime",
            message: message.into(),
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.message)
    }
}

macro_rules! from {
    ($($source:ty => $kind:literal),+ $(,)?) => {$(
        impl From<$source> for Error {
            fn from(error: $source) -> Self {
                Self { kind: $kind, message: error.to_string() }
            }
        }
    )+};
}

from! {
    std::io::Error => "IO",
    rustix::io::Errno => "IO",
    tempfile::PersistError => "IO",
    rusqlite::Error => "SQLite",
    serde_json::Error => "JSON",
    plist::Error => "Plist",
}
