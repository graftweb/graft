use serde::{Serialize, Serializer};

/// An error as the host page receives it: { code, message } with a storage error code (appendix §4).
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{1}")]
    Storage(&'static str, String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Tauri(#[from] tauri::Error),
}

impl Error {
    pub fn not_found(what: impl Into<String>) -> Self {
        Error::Storage("E_STORAGE_NOT_FOUND", what.into())
    }
    pub fn invalid(what: impl Into<String>) -> Self {
        Error::Storage("E_STORAGE_INVALID", what.into())
    }
    fn code(&self) -> &'static str {
        match self {
            Error::Storage(c, _) => c,
            Error::Io(e) => match e.kind() {
                std::io::ErrorKind::NotFound => "E_STORAGE_NOT_FOUND",
                std::io::ErrorKind::AlreadyExists => "E_STORAGE_EXISTS",
                std::io::ErrorKind::PermissionDenied => "E_STORAGE_DENIED",
                std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded => "E_STORAGE_QUOTA",
                _ => "E_STORAGE_IO",
            },
            Error::Tauri(_) => "E_STORAGE_IO",
        }
    }
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("Error", 2)?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}

pub type Result<T> = std::result::Result<T, Error>;
