use std::{
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
};

use pdfium_render::prelude::*;
use sha2::{Digest, Sha256};

#[cfg(target_os = "windows")]
pub const PDFIUM_LIBRARY_NAME: &str = "pdfium.dll";
#[cfg(target_os = "macos")]
pub const PDFIUM_LIBRARY_NAME: &str = "libpdfium.dylib";
#[cfg(all(unix, not(target_os = "macos")))]
pub const PDFIUM_LIBRARY_NAME: &str = "libpdfium.so";

pub(super) fn bind_pdfium(
    candidates: &[PathBuf],
    sha256: Option<&[u8; 32]>,
) -> Result<Box<dyn PdfiumLibraryBindings>, String> {
    let mut failures = Vec::new();

    for path in candidates {
        if !path.is_file() {
            continue;
        }

        // Held until the loader has mapped the file.
        let _pinned = match sha256.map(|expected| pin_verified(path, expected)) {
            Some(Ok(file)) => Some(file),
            Some(Err(error)) => {
                failures.push(format!("{}: {error}", path.display()));
                continue;
            }
            None => None,
        };

        match Pdfium::bind_to_library(path) {
            Ok(bindings) => return Ok(bindings),
            Err(error) => failures.push(format!("{}: {error}", path.display())),
        }
    }

    let details = if failures.is_empty() {
        String::new()
    } else {
        format!(" Attempts: {}", failures.join("; "))
    };

    Err(format!(
        "PDFium runtime could not be loaded. Run `bun run pdfium:download`.{details}"
    ))
}

fn pin_verified(path: &Path, expected: &[u8; 32]) -> Result<File, String> {
    let mut file = open_pinned(path).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();

    file.read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;

    if Sha256::digest(&bytes).as_slice() != expected {
        return Err("not the library this build ships".into());
    }

    Ok(file)
}

/// Shared for reading alone: while the handle lives, nothing can write,
/// rename or delete the file, so the one the loader maps is the one hashed.
#[cfg(windows)]
fn open_pinned(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
}

/// No such lock outside Windows: the file can still change between the hash
/// and the load.
#[cfg(not(windows))]
fn open_pinned(path: &Path) -> io::Result<File> {
    File::open(path)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn scratch_library(contents: &[u8]) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "tfolio-library-{}-{}",
            std::process::id(),
            getrandom::u64().unwrap()
        ));
        fs::create_dir_all(&directory).unwrap();

        let path = directory.join(PDFIUM_LIBRARY_NAME);
        fs::write(&path, contents).unwrap();
        path
    }

    fn sha256(bytes: &[u8]) -> [u8; 32] {
        Sha256::digest(bytes).into()
    }

    #[test]
    fn a_library_with_another_digest_is_never_loaded() {
        let path = scratch_library(b"a stand-in for another library");
        let Err(error) = bind_pdfium(&[path], Some(&sha256(b"the bundled library"))) else {
            panic!("a library with another digest was bound");
        };

        assert!(
            error.contains("not the library this build ships"),
            "{error}"
        );
    }

    #[test]
    fn a_matching_digest_goes_on_to_load() {
        let contents = b"bytes that hash right but are no library";
        let path = scratch_library(contents);
        let Err(error) = bind_pdfium(&[path], Some(&sha256(contents))) else {
            panic!("text was bound as a library");
        };

        assert!(
            !error.contains("not the library this build ships"),
            "{error}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_pinned_library_refuses_writes_renames_and_deletes() {
        let contents = b"the bundled library";
        let path = scratch_library(contents);
        let moved = path.with_extension("moved");
        let pinned = pin_verified(&path, &sha256(contents)).unwrap();

        assert!(File::options().write(true).open(&path).is_err());
        assert!(fs::rename(&path, &moved).is_err());
        assert!(fs::remove_file(&path).is_err());

        drop(pinned);
        fs::rename(&path, &moved).unwrap();
    }
}
