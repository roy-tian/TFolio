use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::recent::RecentFiles;

use super::{DialogOutcome, PdfiumState};

/// A suggestion carrying directories would start the reader in a place of the
/// page's choosing.
fn suggested_file_name(suggested: &str, extension: &str) -> String {
    Path::new(suggested)
        .file_name()
        .and_then(|name| name.to_str())
        .map_or_else(|| format!("document.{extension}"), str::to_string)
}

#[derive(Debug, PartialEq, Eq)]
enum Destination {
    Free(PathBuf),
    /// Named with the export's extension added, over a file the dialog never
    /// asked about replacing.
    Taken(PathBuf),
}

/// Every export's save dialog, named and placed by Rust, never by the WebView:
/// in the document's own folder for a file it came from, the last opened PDF's
/// for one that has never been saved or does not exist yet. The path it picks
/// always ends in `extension`.
pub(super) async fn pick_export_path(
    state: &PdfiumState,
    window: &WebviewWindow,
    document_id: Option<u64>,
    filter_label: String,
    extension: &'static str,
    suggested_name: String,
) -> Result<DialogOutcome<PathBuf>, String> {
    let engine = Arc::clone(&state.engine);
    let parent = window.clone();
    let mut file_name = suggested_file_name(&suggested_name, extension);

    // One gate over every asking: released between them, another dialog could
    // take it and drop a destination the reader already chose.
    let outcome = state
        .run_file_dialog(window, move |first| {
            let mut dialog = Some(first);
            let mut directory = None;

            loop {
                let builder = dialog
                    .take()
                    .unwrap_or_else(|| parent.app_handle().dialog().file().set_parent(&parent));
                let builder = builder
                    .add_filter(filter_label.clone(), &[extension])
                    .set_file_name(file_name.clone());
                let builder = match directory
                    .take()
                    .or_else(|| document_id.and_then(|id| engine.document_source_dir(id)))
                    .or_else(|| parent.state::<RecentFiles>().last_opened_dir())
                {
                    Some(directory) => builder.set_directory(directory),
                    None => builder,
                };
                let picked = match builder.blocking_save_file()?.into_path() {
                    Ok(path) => path,
                    Err(error) => {
                        return Some(Err(format!("the chosen destination is unusable: {error}")))
                    }
                };

                match destination(picked, extension) {
                    Destination::Free(path) => return Some(Ok(path)),
                    // Asked again, so the OS confirms the replacement.
                    Destination::Taken(path) => {
                        if let Some(name) = path.file_name() {
                            file_name = name.to_string_lossy().into_owned();
                        }
                        directory = path.parent().map(Path::to_path_buf);
                    }
                }
            }
        })
        .await?;

    match outcome {
        DialogOutcome::Picked(picked) => picked.map(DialogOutcome::Picked),
        DialogOutcome::Cancelled => Ok(DialogOutcome::Cancelled),
        DialogOutcome::Busy => Ok(DialogOutcome::Busy),
    }
}

/// A typed name keeps its own extension (Windows adds the filter's only to an
/// unregistered one, GTK never does), and a document-control agent encrypts by
/// extension: a PDF saved as `.txt` would be written in the clear.
fn destination(path: PathBuf, extension: &str) -> Destination {
    let Some(named) = with_extension(&path, extension) else {
        return Destination::Free(path);
    };

    // A dangling link counts: the write's rename would replace it unasked.
    if fs::symlink_metadata(&named).is_ok() {
        Destination::Taken(named)
    } else {
        Destination::Free(named)
    }
}

/// `None` for a path already ending in `extension`. Added, never swapped in:
/// `notes v1.2` is not a `.2` file.
fn with_extension(path: &Path, extension: &str) -> Option<PathBuf> {
    match path.extension() {
        Some(current) if current.eq_ignore_ascii_case(extension) => None,
        Some(current) if current.is_empty() => Some(path.with_extension(extension)),
        _ => {
            let mut named = path.as_os_str().to_owned();

            named.push(".");
            named.push(extension);
            Some(named.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn added(path: &str, extension: &str) -> Option<PathBuf> {
        with_extension(Path::new(path), extension)
    }

    #[test]
    fn a_name_in_the_export_s_extension_stays_as_typed() {
        assert_eq!(added("/files/report.pdf", "pdf"), None);
        assert_eq!(added("/files/REPORT.PDF", "pdf"), None);
        assert_eq!(added("/files/parts.zip", "zip"), None);
    }

    #[test]
    fn any_other_name_gains_the_export_s_extension() {
        assert_eq!(
            added("/files/report", "pdf"),
            Some("/files/report.pdf".into())
        );
        assert_eq!(
            added("/files/secret.txt", "pdf"),
            Some("/files/secret.txt.pdf".into())
        );
        assert_eq!(
            added("/files/notes v1.2", "pdf"),
            Some("/files/notes v1.2.pdf".into())
        );
        assert_eq!(
            added("/files/report.", "pdf"),
            Some("/files/report.pdf".into())
        );
        assert_eq!(
            added("/files/parts.7z", "zip"),
            Some("/files/parts.7z.zip".into())
        );
        assert_eq!(
            added("/files/parts.pdf", "zip"),
            Some("/files/parts.pdf.zip".into())
        );
    }

    #[test]
    fn a_name_taken_after_the_extension_is_added_is_asked_about_again() {
        let directory =
            std::env::temp_dir().join(format!("tfolio-export-dialog-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("taken.txt.pdf"), b"%PDF").unwrap();
        fs::write(directory.join("kept.pdf"), b"%PDF").unwrap();

        assert_eq!(
            destination(directory.join("taken.txt"), "pdf"),
            Destination::Taken(directory.join("taken.txt.pdf"))
        );
        assert_eq!(
            destination(directory.join("free.txt"), "pdf"),
            Destination::Free(directory.join("free.txt.pdf"))
        );
        // The dialog already asked about replacing the name the reader typed.
        assert_eq!(
            destination(directory.join("kept.pdf"), "pdf"),
            Destination::Free(directory.join("kept.pdf"))
        );

        fs::remove_dir_all(&directory).unwrap();
    }
}
