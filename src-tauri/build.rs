use std::{env, fs, path::PathBuf};

use sha2::{Digest, Sha256};

fn main() {
    write_pdfium_sha256();
    tauri_build::build()
}

const PDFIUM_DLL: &str = "resources/pdfium/pdfium.dll";

/// What a Windows release checks `pdfium.dll` against before loading it
/// (`src/pdfium/paths.rs`), taken from the file the bundle copies: a step that
/// rewrote it after the build, signing it, would have to be hashed after.
fn write_pdfium_sha256() {
    let windows = env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");

    // Only the Windows digest reads the file: elsewhere a fresh download would
    // rebuild the app for nothing.
    if windows {
        println!("cargo:rerun-if-changed={PDFIUM_DLL}");
    }

    // A build without the library bundles none either: zeros, a digest no file
    // has, refuse whatever is found in its place.
    let bytes = windows.then(|| fs::read(PDFIUM_DLL).ok()).flatten();

    if windows && bytes.is_none() && env::var("PROFILE").as_deref() == Ok("release") {
        println!(
            "cargo:warning={PDFIUM_DLL} is missing: this release will load no PDFium. Run `bun run pdfium:download` first."
        );
    }

    let digest = bytes.map_or([0; 32], |bytes| Sha256::digest(&bytes).into());
    let expression = format!("{digest:?}");
    let output =
        PathBuf::from(env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR")).join("pdfium_sha256.rs");

    fs::write(output, expression).expect("the digest should be writable");
}
