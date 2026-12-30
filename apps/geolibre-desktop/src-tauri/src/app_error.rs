//! Structured error type for shared desktop backend helpers (`fs_util`, `http_client`).
//!
//! Serializes as its human-readable `Display` string so existing Tauri IPC
//! callers remain backward-compatible while shared helpers use typed variants
//! instead of bare `Result<T, String>`.

use std::fmt;

#[derive(Debug)]
pub(crate) enum AppError {
    InvalidInput(String),
    FileTooLarge {
        max_bytes: u64,
    },
    Io {
        context: String,
        source: std::io::Error,
    },
    Http(String),
    Internal(String),
}

impl AppError {
    pub(crate) fn io(context: impl Into<String>, source: std::io::Error) -> Self {
        Self::Io {
            context: context.into(),
            source,
        }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(msg) | Self::Http(msg) | Self::Internal(msg) => f.write_str(msg),
            Self::FileTooLarge { max_bytes } => {
                write!(f, "File exceeds the {max_bytes}-byte size limit")
            }
            Self::Io { context, source } => {
                if context.is_empty() {
                    write!(f, "{source}")
                } else {
                    write!(f, "{context}: {source}")
                }
            }
        }
    }
}

impl std::error::Error for AppError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            _ => None,
        }
    }
}

impl serde::Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl From<AppError> for String {
    fn from(error: AppError) -> Self {
        error.to_string()
    }
}

impl From<std::io::Error> for AppError {
    fn from(source: std::io::Error) -> Self {
        Self::Io {
            context: String::new(),
            source,
        }
    }
}

impl From<reqwest::Error> for AppError {
    fn from(error: reqwest::Error) -> Self {
        Self::Http(error.without_url().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_as_display_string() {
        let err = AppError::io(
            "Could not write file",
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"),
        );
        let json = serde_json::to_string(&err).unwrap();
        assert_eq!(json, "\"Could not write file: denied\"");
        assert_eq!(String::from(err), "Could not write file: denied");
    }

    #[test]
    fn displays_structured_variants() {
        assert_eq!(
            AppError::InvalidInput("bad url".into()).to_string(),
            "bad url"
        );
        assert_eq!(
            AppError::FileTooLarge { max_bytes: 512 }.to_string(),
            "File exceeds the 512-byte size limit"
        );
        assert_eq!(AppError::Http("timeout".into()).to_string(), "timeout");
        assert_eq!(AppError::Internal("oops".into()).to_string(), "oops");
    }
}
