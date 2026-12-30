//! Shared atomic file-write helper for desktop backend modules.
//!
//! Writes through a uniquely named temporary file created with `create_new(true)`
//! in the target directory (refusing symlinks planted at predictable names),
//! closes the handle before renaming (Windows requirement), and cleans up the
//! temp file on any error.

use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::app_error::AppError;

static ATOMIC_WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Default)]
pub(crate) struct AtomicWriteOptions {
    /// Create parent directories if they do not exist.
    pub(crate) create_parents: bool,
    /// Create the temporary file with `0o600` on Unix.
    pub(crate) owner_only_unix: bool,
    /// Call `sync_all()` before closing and renaming.
    pub(crate) sync: bool,
    /// Apply explicit permissions to the temporary file before renaming.
    pub(crate) preserve_permissions: Option<Permissions>,
}

fn random_suffix() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_ok() {
        let mut hex = String::with_capacity(16);
        for byte in bytes {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        return hex;
    }
    format!(
        "{}-{}",
        std::process::id(),
        ATOMIC_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn create_sibling_temp_file(
    path: &Path,
    options: &AtomicWriteOptions,
) -> Result<(PathBuf, File), AppError> {
    if options.create_parents {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|err| AppError::io("Could not create parent directory", err))?;
            }
        }
    }

    if path.file_name().is_none() {
        return Err(AppError::InvalidInput(format!(
            "Path has no file name: {}",
            path.display()
        )));
    }
    let parent_dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    for _ in 0..16 {
        // Keep the sibling temporary filename short and independent of the
        // destination filename so valid near-255-byte Unicode filenames on
        // ext4/APFS never fail with ENAMETOOLONG.
        let temp_name = format!(
            ".geolibre-tmp-{}-{}.tmp",
            random_suffix(),
            ATOMIC_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let candidate = parent_dir.join(temp_name);
        let mut open = OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        if options.owner_only_unix {
            std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        }
        match open.open(&candidate) {
            Ok(file) => return Ok((candidate, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(AppError::io("Could not create temporary file", err)),
        }
    }

    Err(AppError::Internal(
        "Could not allocate a unique temporary file.".into(),
    ))
}

fn finish_atomic_temp(
    temp_path: &Path,
    target_path: &Path,
    write_result: std::io::Result<()>,
    preserve_permissions: Option<Permissions>,
) -> Result<(), AppError> {
    let finish_result = write_result
        .and_then(|()| {
            if let Some(perms) = preserve_permissions {
                fs::set_permissions(temp_path, perms)?;
            }
            Ok(())
        })
        .and_then(|()| fs::rename(temp_path, target_path));

    if let Err(err) = finish_result {
        let _ = fs::remove_file(temp_path);
        return Err(AppError::from(err));
    }
    Ok(())
}

/// Atomically write `contents` to `path` via a unique sibling temporary file.
pub(crate) fn write_file_atomic(
    path: &Path,
    contents: &[u8],
    options: AtomicWriteOptions,
) -> Result<(), AppError> {
    let (temp_path, mut temp_file) = create_sibling_temp_file(path, &options)?;

    let write_result = (|| -> std::io::Result<()> {
        temp_file.write_all(contents)?;
        if options.sync {
            temp_file.sync_all()?;
        }
        Ok(())
    })();
    // Close handle before set_permissions/rename/unlink (required on Windows).
    drop(temp_file);

    finish_atomic_temp(&temp_path, path, write_result, options.preserve_permissions)
}

/// Atomically copy `src` to `dst` by streaming into a unique sibling temporary
/// file created with `create_new(true)` and renaming it into place.
#[cfg_attr(feature = "mas", allow(dead_code))]
pub(crate) fn copy_file_atomic(
    src: &Path,
    dst: &Path,
    options: AtomicWriteOptions,
) -> Result<(), AppError> {
    let mut source = File::open(src)
        .map_err(|err| AppError::io("Could not open source file for atomic copy", err))?;
    let (temp_path, mut temp_file) = create_sibling_temp_file(dst, &options)?;

    let write_result = (|| -> std::io::Result<()> {
        std::io::copy(&mut source, &mut temp_file)?;
        if options.sync {
            temp_file.sync_all()?;
        }
        Ok(())
    })();
    // Close handle before set_permissions/rename/unlink (required on Windows).
    drop(temp_file);

    finish_atomic_temp(&temp_path, dst, write_result, options.preserve_permissions)
}

/// Read a regular file into memory while enforcing `max_bytes` against both
/// pre-read file metadata and actual bytes read (`Read::take(max_bytes + 1)`),
/// so growing files or TOCTOU races cannot bypass the cap.
pub(crate) fn read_file_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, AppError> {
    // Reject non-regular files (such as FIFOs/named pipes) before `File::open`
    // so opening a FIFO for reading cannot block waiting for a writer.
    let pre_meta = fs::metadata(path)?;
    if !pre_meta.is_file() {
        return Err(AppError::InvalidInput("Not a regular file".into()));
    }
    let file = File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(AppError::InvalidInput("Not a regular file".into()));
    }
    if meta.len() > max_bytes {
        return Err(AppError::FileTooLarge { max_bytes });
    }
    let initial_cap = usize::try_from(meta.len().min(max_bytes).min(8 * 1024 * 1024)).unwrap_or(0);
    let mut bytes = Vec::with_capacity(initial_cap);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(AppError::FileTooLarge { max_bytes });
    }
    Ok(bytes)
}

/// Read a UTF-8 regular file into a `String`, enforcing `max_bytes`.
pub(crate) fn read_to_string_bounded(path: &Path, max_bytes: u64) -> Result<String, AppError> {
    let bytes = read_file_bounded(path, max_bytes)?;
    String::from_utf8(bytes).map_err(|err| {
        AppError::io(
            "File is not valid UTF-8",
            std::io::Error::new(std::io::ErrorKind::InvalidData, err),
        )
    })
}

/// Whether `name` has a Windows reserved device name as its base stem
/// (case-insensitive, with or without an extension, including superscript
/// COM/LPT forms).
pub(crate) fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_replaces_atomically() {
        let dir = std::env::temp_dir().join(format!("geolibre-fs-util-{}", random_suffix()));
        let target = dir.join("nested").join("sample.json");
        write_file_atomic(
            &target,
            b"{\"v\":1}",
            AtomicWriteOptions {
                create_parents: true,
                owner_only_unix: true,
                sync: true,
                preserve_permissions: None,
            },
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"v\":1}");

        write_file_atomic(
            &target,
            b"{\"v\":2}",
            AtomicWriteOptions {
                create_parents: false,
                owner_only_unix: true,
                sync: true,
                preserve_permissions: None,
            },
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"v\":2}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn supports_near_255_byte_unicode_filenames() {
        let dir = std::env::temp_dir().join(format!("geolibre-fs-unicode-{}", random_suffix()));
        let long_unicode_name = format!("{}.json", "春".repeat(80));
        assert_eq!(long_unicode_name.len(), 245);
        let target = dir.join(&long_unicode_name);
        write_file_atomic(
            &target,
            b"{\"ok\":true}",
            AtomicWriteOptions {
                create_parents: true,
                owner_only_unix: true,
                sync: true,
                preserve_permissions: None,
            },
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"ok\":true}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_file_atomic_streams_and_replaces_without_leftover_temps() {
        let dir = std::env::temp_dir().join(format!("geolibre-fs-copy-{}", random_suffix()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("source.bin");
        let dst = dir.join("dest.bin");
        fs::write(&src, b"new-payload").unwrap();
        fs::write(&dst, b"old-payload").unwrap();

        copy_file_atomic(
            &src,
            &dst,
            AtomicWriteOptions {
                create_parents: false,
                owner_only_unix: true,
                sync: true,
                preserve_permissions: None,
            },
        )
        .unwrap();

        assert_eq!(fs::read(&dst).unwrap(), b"new-payload");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_file_bounded_accepts_exact_limit_and_rejects_oversized() {
        let dir = std::env::temp_dir().join(format!("geolibre-fs-bounded-{}", random_suffix()));
        fs::create_dir_all(&dir).unwrap();
        let exact = dir.join("exact.txt");
        let over = dir.join("over.txt");
        fs::write(&exact, b"12345").unwrap();
        fs::write(&over, b"123456").unwrap();

        assert_eq!(read_file_bounded(&exact, 5).unwrap(), b"12345");
        assert_eq!(read_to_string_bounded(&exact, 5).unwrap(), "12345");
        let err = read_file_bounded(&over, 5).unwrap_err();
        assert!(matches!(err, AppError::FileTooLarge { max_bytes: 5 }));
        assert!(err.to_string().contains("size limit"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn read_file_bounded_rejects_fifo_without_blocking() {
        let dir = std::env::temp_dir().join(format!("geolibre-fs-fifo-{}", random_suffix()));
        fs::create_dir_all(&dir).unwrap();
        let fifo = dir.join("pipe.prj");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("mkfifo should run on Unix");
        assert!(status.success(), "mkfifo failed");

        let err = read_file_bounded(&fifo, 1024)
            .expect_err("FIFO must be rejected as a non-regular file without blocking");
        assert!(
            matches!(err, AppError::InvalidInput(_)),
            "unexpected error variant: {err:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_windows_reserved_device_names() {
        for reserved in [
            "CON",
            "con",
            "Con.txt",
            "PRN.zip",
            "aux.json",
            "NUL",
            "COM1",
            "com9.h5",
            "LPT1",
            "lpt9.tar.gz",
            "COM¹.txt",
            "lpt³.log",
        ] {
            assert!(
                is_windows_reserved_device_name(reserved),
                "expected {reserved} to be reserved"
            );
        }
        for safe in ["CON1", "CONSOLE.txt", "COM0", "LPT0", "normal.geojson", ""] {
            assert!(
                !is_windows_reserved_device_name(safe),
                "expected {safe} to be allowed"
            );
        }
    }
}
