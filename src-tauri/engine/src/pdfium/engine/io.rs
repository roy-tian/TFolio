use std::{
    io::{self, BufWriter, Write},
    time::SystemTime,
};

#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_HIDDEN;

use super::*;

// Buffer writes into 256 KiB chunks so small writes over SMB/LAN don't thrash
// round-trips while still leaving regular cancellation points during save.
pub(super) const SAVE_WRITE_BUFFER_BYTES: usize = 256 * 1024;
pub(super) const SAVE_CANCELLED_ERROR: &str = "saving was cancelled";

struct CancellableWriter<W: Write, F: Fn() -> bool> {
    inner: BufWriter<W>,
    is_cancelled: F,
}

impl<W: Write, F: Fn() -> bool> CancellableWriter<W, F> {
    fn new(writer: W, is_cancelled: F) -> Self {
        Self {
            inner: BufWriter::with_capacity(SAVE_WRITE_BUFFER_BYTES, writer),
            is_cancelled,
        }
    }

    #[cfg(test)]
    fn finish(mut self) -> io::Result<()> {
        self.flush()
    }

    fn into_inner(mut self) -> io::Result<W> {
        self.flush()?;
        self.inner
            .into_inner()
            .map_err(io::IntoInnerError::into_error)
    }
}

impl<W: Write, F: Fn() -> bool> Write for CancellableWriter<W, F> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if (self.is_cancelled)() {
            return Err(io::Error::other(SAVE_CANCELLED_ERROR));
        }

        self.inner.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        if (self.is_cancelled)() {
            return Err(io::Error::other(SAVE_CANCELLED_ERROR));
        }

        self.inner.flush()
    }
}

// One add or merge reads at most this many files, and at most this many
// bytes of them on disk: the frontend asks before going past either
// (`batchLimits.ts`), and these refuse what gets past it.
pub(super) const MAX_MERGE_FILES: usize = 256;
pub(super) const MAX_MERGE_BYTES: u64 = 512 * 1024 * 1024;

/// A file written beside its destination and put in place by `commit` —
/// every byte on disk first — or, dropped uncommitted, removed again: a
/// destination is never left half-written. Split so a caller can let the
/// documents lock go between the write PDFium does and the disk's own wait.
pub(super) struct StagedFile {
    path: PathBuf,
    directory: PathBuf,
    temporary: PathBuf,
    file: Option<fs::File>,
}

impl StagedFile {
    pub(super) fn beside(path: &Path) -> Result<Self, String> {
        // A fresh export has nothing to canonicalize; the given path is it.
        let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        // A bare name has `""` for a parent, which would put the temporary file in
        // the start directory — losing the atomic rename, which needs one filesystem.
        let directory = match path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
            _ => return Err(format!("{} is not a usable destination", path.display())),
        };
        // Random, and created only if absent: a guessable name could sit as a
        // symlink, and a launch-reset counter would hit a crash's leftover forever.
        let suffix = getrandom::u64()
            .map_err(|error| format!("could not name a temporary file: {error}"))?;
        let temporary = directory.join(staged_name(&path, suffix));

        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        // A leading dot hides nothing on Windows, and a crash's leftover there
        // now ends in `.pdf` like the reader's own files.
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::attributes(&mut options, FILE_ATTRIBUTE_HIDDEN);

        let file = options.open(&temporary).map_err(|error| {
            write_error(
                &error,
                format!("could not write beside {}: {error}", path.display()),
            )
        })?;

        Ok(Self {
            path,
            directory,
            temporary,
            file: Some(file),
        })
    }

    /// Through the handle `create_new` proved ours, never by name again: in
    /// that gap the path could be swapped for a symlink.
    pub(super) fn file(&mut self) -> &mut fs::File {
        self.file
            .as_mut()
            .expect("a staged file keeps its handle until it is committed")
    }

    fn take_file(&mut self) -> fs::File {
        self.file
            .take()
            .expect("a staged file keeps its handle until it is committed")
    }

    fn put_file(&mut self, file: fs::File) {
        self.file = Some(file);
    }

    /// Staged in chunks so a cancelled write over a slow link stops before committing.
    pub(super) fn holding_cancellable(
        path: &Path,
        bytes: &[u8],
        operation: &OperationGuard<'_>,
    ) -> Result<Self, String> {
        let mut staged = Self::beside(path)?;

        for chunk in bytes.chunks(SAVE_WRITE_BUFFER_BYTES) {
            if operation.is_cancelled() {
                return Err(SAVE_CANCELLED_ERROR.into());
            }

            staged.file().write_all(chunk).map_err(|error| {
                write_error(&error, format!("could not write the document: {error}"))
            })?;
        }

        Ok(staged)
    }

    pub(super) fn commit(mut self) -> Result<(), String> {
        let file = self
            .file
            .take()
            .expect("a staged file keeps its handle until it is committed");

        // A rename keeps attributes: the file would land hidden. Before the
        // flush, so the change is on disk with the bytes.
        #[cfg(windows)]
        unhide(&file).map_err(|error| {
            write_error(&error, format!("could not write the document: {error}"))
        })?;
        // The rename only orders the replacement; a crash between an unsynced
        // rename and the writeback would leave a hollow file behind the name.
        file.sync_all().map_err(|error| {
            write_error(&error, format!("could not flush the document: {error}"))
        })?;
        drop(file);

        // The temporary was born with default permissions; the file it replaces may
        // be tighter (a 0600 document must not come back 0644). Best effort.
        if let Ok(metadata) = fs::metadata(&self.path) {
            let _ = fs::set_permissions(&self.temporary, metadata.permissions());
        }

        fs::rename(&self.temporary, &self.path).map_err(|error| {
            write_error(
                &error,
                format!("could not write to {}: {error}", self.path.display()),
            )
        })?;
        // In place: nothing for the drop to take back.
        self.temporary = PathBuf::new();

        // The rename itself lives in the directory; flush that too, best
        // effort, so the replacement survives a crash.
        if let Ok(handle) = fs::File::open(&self.directory) {
            let _ = handle.sync_all();
        }

        Ok(())
    }
}

/// How an export lands its file: PDFium's write staged at once, or PDFium's
/// bytes still to be given their outline, off the documents lock.
enum Staging {
    Staged(StagedFile),
    Outlined(Vec<u8>, Vec<OutlineNode>),
    EditedOutline(Vec<u8>, Vec<outline::ResolvedOutlineItem>),
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        // Hidden, so one left behind is one the reader would never find.
        if !self.temporary.as_os_str().is_empty() {
            self.file = None;
            let _ = fs::remove_file(&self.temporary);
        }
    }
}

/// Writes `path` via a temporary file beside it, renamed into place only once
/// every byte is on disk; `false` abandons, leaving nothing half-written.
pub(super) fn write_file_atomically(
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> Result<bool, String>,
) -> Result<bool, String> {
    let mut staged = StagedFile::beside(path)?;

    if !write(staged.file())? {
        return Ok(false);
    }

    staged.commit().map(|()| true)
}

/// Longer extensions are dropped from a temporary's name, keeping it in NAME_MAX.
const MAX_STAGED_EXTENSION: usize = 16;

/// The destination's extension goes last: a document-control agent that
/// encrypts by extension does so when the file is created, and may not follow
/// a rename from another extension onto `.pdf` or `.zip`.
pub(super) fn staged_name(path: &Path, suffix: u64) -> String {
    fn text(part: Option<&std::ffi::OsStr>) -> Option<&str> {
        part.and_then(|part| part.to_str())
    }

    // An empty extension (`report.`) would end the name in a dot, which Windows strips.
    match text(path.extension())
        .filter(|extension| !extension.is_empty() && extension.len() <= MAX_STAGED_EXTENSION)
    {
        Some(extension) => format!(
            ".{}.{suffix:016x}.tfolio-save.{extension}",
            bounded_file_name(text(path.file_stem()).unwrap_or("document")),
        ),
        None => format!(
            ".{}.{suffix:016x}.tfolio-save",
            bounded_file_name(text(path.file_name()).unwrap_or("document.pdf")),
        ),
    }
}

/// Through the handle, as everything after `create_new` is.
#[cfg(windows)]
fn unhide(file: &fs::File) -> std::io::Result<()> {
    use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, SetFileInformationByHandle, FILE_ATTRIBUTE_NORMAL, FILE_BASIC_INFO,
    };

    let attributes = file.metadata()?.file_attributes() & !FILE_ATTRIBUTE_HIDDEN;
    // Zero times leave each time as it is; zero attributes would too.
    let info = FILE_BASIC_INFO {
        CreationTime: 0,
        LastAccessTime: 0,
        LastWriteTime: 0,
        ChangeTime: 0,
        FileAttributes: if attributes == 0 {
            FILE_ATTRIBUTE_NORMAL
        } else {
            attributes
        },
    };

    // SAFETY: the handle is the open file's own, and `info` outlives the call,
    // which reads exactly `size_of::<FILE_BASIC_INFO>()` bytes from it.
    let set = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileBasicInfo,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };

    if set == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// At most 200 bytes, cut on a character boundary: the temporary adds a dot,
/// sixteen hex digits, `.tfolio-save` and at most a 16-byte extension, all
/// within the 255-byte NAME_MAX.
pub(super) fn bounded_file_name(name: &str) -> &str {
    const BUDGET: usize = 200;

    if name.len() <= BUDGET {
        return name;
    }

    let mut end = BUDGET;

    while !name.is_char_boundary(end) {
        end -= 1;
    }

    &name[..end]
}

/// Whether `path` is the file of an open document other than `except`, aliases
/// included. The destination is read once: the scan runs under the documents lock.
pub(super) fn is_open_document_file(
    documents: &HashMap<u64, OpenDocument>,
    path: &Path,
    except: Option<u64>,
) -> bool {
    let target = FileKey::of(path);

    documents.iter().any(|(id, document)| {
        Some(*id) != except
            && document
                .source_path
                .as_deref()
                .is_some_and(|source| FileKey::of(source).names_same_file(&target))
    })
}

/// A wire value the frontend matches verbatim (`EXPORT_TARGET_OPEN` in
/// `src/lib/pdf.ts`), not a message.
pub(super) const EXPORT_TARGET_OPEN_ERROR: &str = "tfolio:export-target-open";

/// A copy-only document asked to write over its own file — the one a
/// sourceless document adopted on its first export included. Matched as
/// `EXPORT_COPY_ONLY` in `src/lib/pdf.ts`.
pub(super) const EXPORT_COPY_ONLY_ERROR: &str = "tfolio:export-copy-only";

/// A destination the OS will not let this process write: a read-only file,
/// folder or volume — or, on Windows, a file another program holds open,
/// which fails the rename the same way. Matched as `EXPORT_DENIED` in
/// `src/lib/pdf.ts`.
pub(super) const EXPORT_DENIED_ERROR: &str = "tfolio:export-denied";

/// A destination with no room left for the file. Matched as `EXPORT_NO_SPACE`
/// in `src/lib/pdf.ts`.
pub(super) const EXPORT_NO_SPACE_ERROR: &str = "tfolio:export-no-space";

/// A destination whose folder is gone since it was chosen: moved, deleted,
/// or on a drive taken out. Matched as `EXPORT_TARGET_MISSING` in `src/lib/pdf.ts`.
pub(super) const EXPORT_TARGET_MISSING_ERROR: &str = "tfolio:export-target-missing";

/// A copy built page by page whose document changed under it, so it was not
/// written. Matched as `EXPORT_DOCUMENT_CHANGED` in `src/lib/pdf.ts`.
pub(super) const EXPORT_DOCUMENT_CHANGED_ERROR: &str = "tfolio:export-document-changed";

/// Bytes PDFium refused with no PDF header near their start: most often a file
/// a document-control agent keeps encrypted, read by a process it does not
/// decrypt for. Matched as `NOT_A_PDF` in `src/lib/pdf.ts`.
pub(super) const NOT_A_PDF_ERROR: &str = "tfolio:not-a-pdf";

/// How far in a reader looks for the header past leading junk: PDFium accepts
/// one starting at any of the first 1024 offsets.
const PDF_HEADER_WINDOW: usize = 1024;

pub(super) fn has_pdf_header(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(PDF_HEADER_WINDOW + 3)]
        .windows(4)
        .any(|window| window == b"%PDF")
}

/// Words PDFium's refusal only after it: PDFium may open what a header search
/// would not, so the search never refuses a file on its own.
pub(super) fn open_error(had_header: bool, error: impl std::fmt::Display) -> String {
    if had_header {
        format!("PDFium could not open the document: {error}")
    } else {
        NOT_A_PDF_ERROR.into()
    }
}

/// A refusal the reader can act on travels as a code the frontend words;
/// anything else keeps its message for the log.
pub(super) fn write_error(error: &std::io::Error, message: String) -> String {
    use std::io::ErrorKind;

    match error.kind() {
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => EXPORT_DENIED_ERROR.into(),
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded | ErrorKind::FileTooLarge => {
            EXPORT_NO_SPACE_ERROR.into()
        }
        ErrorKind::NotFound | ErrorKind::NotADirectory => EXPORT_TARGET_MISSING_ERROR.into(),
        _ => message,
    }
}

/// A file as it stood when read: what tells a later look that it changed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Fingerprint {
    len: u64,
    modified: Option<SystemTime>,
}

impl Fingerprint {
    pub(super) fn of(metadata: &fs::Metadata) -> Self {
        Self {
            len: metadata.len(),
            modified: metadata.modified().ok(),
        }
    }
}

pub(super) fn fingerprint(path: &Path) -> Option<Fingerprint> {
    fs::metadata(path)
        .ok()
        .map(|metadata| Fingerprint::of(&metadata))
}

/// A PDF read into memory under the app's ceiling, sized from metadata first so
/// an oversized file is refused before it is read — and checked again after.
pub(super) fn read_pdf_bytes(path: &Path) -> Result<Vec<u8>, String> {
    read_pdf_file(path).map(|(bytes, _)| bytes)
}

/// `read_pdf_bytes` with the fingerprint of the metadata it sized the read by:
/// taken before the read, so a file changed during it never matches it again.
pub(super) fn read_pdf_file(path: &Path) -> Result<(Vec<u8>, Fingerprint), String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("could not open {}: {error}", path.display()))?;

    if !metadata.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }

    if metadata.len() > MAX_PDF_BYTES as u64 {
        return Err(size_limit_error());
    }

    let bytes =
        fs::read(path).map_err(|error| format!("could not read {}: {error}", path.display()))?;

    if bytes.is_empty() {
        return Err("PDF file is empty".into());
    }

    if bytes.len() > MAX_PDF_BYTES {
        return Err(size_limit_error());
    }

    Ok((bytes, Fingerprint::of(&metadata)))
}

/// A merge source as read off the disk: a PDF's bytes or an image's prepared
/// payload, read and decoded before PDFium, and the lock its work needs, is involved.
pub(super) enum SourceFile {
    Pdf(Vec<u8>),
    Image(PreparedImage),
}

pub(super) fn read_merge_source(path: &Path) -> Result<SourceFile, String> {
    if is_merge_image(path) {
        read_image(path).map(SourceFile::Image)
    } else {
        read_pdf_bytes(path).map(SourceFile::Pdf)
    }
}

/// PDFium's half of loading a source, for the caller to run under the lock.
pub(super) fn load_merge_source<'a>(
    pdfium: &'a Pdfium,
    source: SourceFile,
    path: &Path,
) -> Result<PdfDocument<'a>, String> {
    match source {
        SourceFile::Image(image) => image_page_document(pdfium, &image, path),
        // The error wording matches `open`'s, so an encrypted file is refused
        // the same way whichever door it comes through.
        SourceFile::Pdf(bytes) => {
            let had_header = has_pdf_header(&bytes);

            pdfium
                .load_pdf_from_byte_vec(bytes, None)
                .map_err(|error| open_error(had_header, error))
        }
    }
}

/// A merge's document between imports, which each take the lock for their
/// own PDFium work. Closed under the lock however the run ends — early
/// returns included — since closing is PDFium work too. Callers declare their
/// lock guards after it, so a guard is always given back before this takes one.
pub(super) struct MergeDraft<'a> {
    engine: &'a PdfiumEngine,
    document: Option<PdfDocument<'static>>,
}

impl<'a> MergeDraft<'a> {
    pub(super) fn new(engine: &'a PdfiumEngine) -> Result<Self, String> {
        let _documents = engine.lock_documents()?;
        let document = engine
            .pdfium
            .create_new_pdf()
            .map_err(|error| format!("PDFium could not create a document: {error}"))?;

        Ok(Self {
            engine,
            document: Some(document),
        })
    }

    /// A document made under the lock the caller holds, closed as a draft's.
    pub(super) fn holding(engine: &'a PdfiumEngine, document: PdfDocument<'static>) -> Self {
        Self {
            engine,
            document: Some(document),
        }
    }

    /// Only while the caller holds the lock.
    pub(super) fn document(&mut self) -> &mut PdfDocument<'static> {
        self.document
            .as_mut()
            .expect("a merge draft keeps its document until it is closed")
    }

    /// Also only while the caller holds the lock.
    pub(super) fn close(&mut self) {
        self.document = None;
    }
}

impl Drop for MergeDraft<'_> {
    fn drop(&mut self) {
        if let Some(document) = self.document.take() {
            let _documents = self.engine.lock_documents();
            drop(document);
        }
    }
}

/// Page `index` onto a fresh A4 sheet as a form XObject: PDFium cannot resize
/// an imported page, and a form leaves annotations behind, hence opt-in only.
pub(super) fn append_page_fitted_to_a4<'a>(
    merged: &mut PdfDocument<'a>,
    source: &PdfDocument<'a>,
    index: PdfPageIndex,
    path: &Path,
) -> Result<(), String> {
    let failed = |what: &str, error: PdfiumError| {
        format!(
            "PDFium could not {what} page {} of {}: {error}",
            index + 1,
            path.display()
        )
    };
    // Through `objects_mut`, the accessor keeping the document's lifetime: the
    // form must outlive the page borrow to reach the sheet built below.
    let mut page = source
        .pages()
        .get(index)
        .map_err(|error| failed("load", error))?;
    // The displayed size, `/Rotate` applied — the space the form arrives in too,
    // since PDFium builds it through the page's display matrix.
    let placement = a4_placement(page.width().value, page.height().value);
    let mut form = page
        .objects_mut()
        .copy_into_x_object_form_object(merged)
        .map_err(|error| failed("copy", error))?;

    // One matrix, not a scale then a translate: PDFium composes each call onto
    // what the object carries, and these offsets are measured on the sheet.
    form.transform(
        placement.scale as PdfMatrixValue,
        0.0,
        0.0,
        placement.scale as PdfMatrixValue,
        placement.left as PdfMatrixValue,
        placement.bottom as PdfMatrixValue,
    )
    .map_err(|error| failed("place", error))?;

    let mut sheet = merged
        .pages_mut()
        .create_page_at_end(PdfPagePaperSize::Custom(
            PdfPoints::new(placement.sheet_width),
            PdfPoints::new(placement.sheet_height),
        ))
        .map_err(|error| format!("PDFium could not create the A4 sheet: {error}"))?;

    sheet
        .objects_mut()
        .add_object(form)
        .map_err(|error| failed("add", error))?;
    sheet
        .regenerate_content()
        .map_err(|error| failed("finish the sheet for", error))?;

    Ok(())
}

pub(super) fn merge_file_limit_error() -> String {
    format!("a document takes at most {MAX_MERGE_FILES} files at once")
}

pub(super) fn merge_bytes_limit_error() -> String {
    format!(
        "a document takes at most {} MB of files at once",
        MAX_MERGE_BYTES / 1024 / 1024
    )
}

/// One virtual padding blank to materialize into an output copy.
pub(super) struct PaddingSheetSpec {
    pub(super) after: usize,
    pub(super) width: f32,
    pub(super) height: f32,
    pub(super) page_number: Option<PaddingPageNumber>,
}

impl PdfiumEngine {
    /// Every Word document among `paths` as a PDF, or the refusal saying why
    /// not; the stop flag is the caller's, each pipeline under its own operation.
    pub(super) fn resolve_word_documents(
        &self,
        paths: &[PathBuf],
        enabled: bool,
        cancelled: &dyn Fn() -> bool,
        on_converted: &mut dyn FnMut(),
    ) -> Vec<crate::convert::Entry> {
        if !enabled
            || !paths
                .iter()
                .any(|path| crate::convert::is_word_document(path))
        {
            return paths
                .iter()
                .map(|_| crate::convert::Entry::NotWord)
                .collect();
        }

        match self.word.resolve(paths, cancelled, on_converted) {
            Ok(entries) => entries,
            Err(_) => paths
                .iter()
                .map(|path| {
                    if crate::convert::is_word_document(path) {
                        crate::convert::Entry::Failed(crate::convert::ConvertError::Failed(
                            "stopped by the reader".into(),
                        ))
                    } else {
                        crate::convert::Entry::NotWord
                    }
                })
                .collect(),
        }
    }

    pub fn save(&self, document_id: u64) -> Result<(), String> {
        let operation = self.begin_operation(OperationTarget::Save(document_id));
        let _commits = self.lock_commits()?;
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;

        // Layer ownership ends at close, so a saved-over file keeps a mark this
        // app can no longer lift; checked here, the WebView can call the command.
        if entry
            .owned_content
            .as_ref()
            .is_some_and(OwnedContentState::has_active_layer)
        {
            return Err(
                "a document with a watermark or page numbers may only be exported as a copy, not saved over its own file"
                    .into(),
            );
        }

        // Copies of such pages carry the same restriction, for the same
        // reason: again enforced here, not trusted to the disabled key.
        if !entry.merged_page_ids.is_empty() {
            return Err(
                "a document holding copies of pages with a watermark or page numbers may only be exported as a copy, not saved over its own file"
                    .into(),
            );
        }

        if entry.bound_to_signed_original() {
            return Err(
                "a document opened with intact digital signatures may only be exported as a copy, not saved over its own file"
                    .into(),
            );
        }

        // The reader's choice, kept here so the WebView cannot skip it: the
        // file stays as it was, and the combined pages go to a new one.
        if entry.combined() {
            return Err(
                "a document with pages added from other files may only be saved as a new file, not over its own"
                    .into(),
            );
        }

        let path = entry.source_path.clone().ok_or_else(|| {
            "this document was opened from bytes, so there is no file to save over".to_string()
        })?;
        // A file added with intact signatures may also have been opened without
        // them elsewhere or signed on disk since: never write over it.
        if self.is_signed_file(&documents, &path) {
            return Err(signatures::EXPORT_SIGNED_ERROR.into());
        }
        let entry = open_entry_mut(&mut documents, document_id)?;
        let (version, loaded_len) = (entry.content_version, entry.loaded_len);
        let edits = entry.resolved_outline_edits();

        if let Some(edits) = edits {
            let bytes = self.document_bytes(entry)?;

            drop(documents);

            let written = outline::apply_outline_edits(bytes, &edits)
                .and_then(|bytes| StagedFile::holding_cancellable(&path, &bytes, &operation))
                .and_then(|staged| {
                    if operation.is_cancelled() {
                        Err(SAVE_CANCELLED_ERROR.into())
                    } else {
                        staged.commit()
                    }
                });

            if let Err(error) = written {
                self.after_failed_commit(document_id, |entry| {
                    if entry.content_version == version {
                        entry.loaded_len = loaded_len;
                    }
                });

                return Err(error);
            }
        } else {
            let staged = self.stage_document(entry, &path, &operation)?;

            drop(documents);
            let committed = if operation.is_cancelled() {
                Err(SAVE_CANCELLED_ERROR.into())
            } else {
                staged.commit()
            };

            committed.inspect_err(|_| {
                self.after_failed_commit(document_id, |entry| {
                    if entry.content_version == version {
                        entry.loaded_len = loaded_len;
                    }
                });
            })?;
        }
        self.record_written(document_id, &path);

        Ok(())
    }

    /// Whether something other than this document has written its file since
    /// the document last read or wrote it — for a converted one, its image or
    /// Word file since the conversion. A file gone, or none to compare, has
    /// nothing newer to offer.
    pub fn document_file_changed(&self, document_id: u64) -> Result<bool, String> {
        // A commit in flight would read as someone else's write until it has
        // recorded its own; saves take this lock first, so this waits it out.
        let _commits = self.lock_commits()?;
        let (path, expected) = {
            let documents = self.lock_documents()?;
            let entry = open_entry(&documents, document_id)?;

            match (&entry.source_path, &entry.converted_from) {
                (Some(path), _) => (path.clone(), entry.source_fingerprint),
                (None, Some(source)) => (source.path.clone(), Some(source.fingerprint)),
                (None, None) => return Ok(false),
            }
        };

        // Off the documents lock: the file may sit on slow storage.
        Ok(expected
            .zip(fingerprint(&path))
            .is_some_and(|(expected, current)| expected != current))
    }

    /// The file a commit just landed is this document's own write, which an
    /// open of it again must not take for someone else's. Taken while the
    /// writer still holds the commits lock, so no check sees the file first.
    fn record_written(&self, document_id: u64, path: &Path) {
        let written = fingerprint(path);

        if let Ok(mut documents) = self.lock_documents() {
            if let Ok(entry) = open_entry_mut(&mut documents, document_id) {
                entry.source_fingerprint = written;
                entry.converted_from = None;
            }
        }
    }

    /// The folder a save-as dialog should open in for this document: its own
    /// file's, when it has one. `None` — no file, or the store busy with an
    /// edit — tells the caller to fall back elsewhere.
    pub fn document_source_dir(&self, document_id: u64) -> Option<PathBuf> {
        let documents = self.try_lock_documents()?;
        open_entry(&documents, document_id)
            .ok()?
            .source_path
            .as_deref()
            .and_then(|source| source.parent())
            .filter(|parent| !parent.as_os_str().is_empty())
            .map(|parent| parent.to_path_buf())
    }

    /// Writes to `path` and binds the document to it — a true save-as, after
    /// which `save` writes there and the old file stays as it was. A copy-only
    /// document with a file stays bound to it: `save` refuses that file, so
    /// binding the copy would refuse the next write to the copy as well.
    pub fn export_to(&self, document_id: u64, path: &Path) -> Result<ExportOutcome, String> {
        let operation = self.begin_operation(OperationTarget::Save(document_id));
        let _commits = self.lock_commits()?;
        let mut documents = self.lock_documents()?;

        // Two documents bound to one file would each save over the other's
        // edits, and a copy landing there would leave the holder's history lying.
        if is_open_document_file(&documents, path, Some(document_id)) {
            return Err(EXPORT_TARGET_OPEN_ERROR.into());
        }

        // Its own signed file included, wherever the document is bound now.
        if self.is_signed_file(&documents, path) {
            return Err(signatures::EXPORT_SIGNED_ERROR.into());
        }

        let entry = open_entry_mut(&mut documents, document_id)?;
        let copy_only = entry
            .owned_content
            .as_ref()
            .is_some_and(OwnedContentState::has_active_layer)
            || !entry.merged_page_ids.is_empty();

        // The same refusal `save` makes, at the other exit. This resolves
        // aliases: a missed twin would destroy the original. Added files'
        // pages go to a new file too, though the document then follows them.
        if (copy_only || entry.combined())
            && entry
                .source_path
                .as_deref()
                .is_some_and(|source| same_file(source, path))
        {
            return Err(EXPORT_COPY_ONLY_ERROR.into());
        }

        // Unchanged, the copy is the file itself: PDFium's rewrite would break
        // every signature. Not rebound, since that copy is a signed original too.
        if entry.content_version == 0 && entry.bound_to_signed_original() {
            if let Some(original) = entry.signed_original.clone() {
                let signatures = entry.signatures();

                drop(documents);
                signatures::copy_original(&original, path, &|| operation.is_cancelled())?;

                return Ok(ExportOutcome {
                    path: path.to_string_lossy().into_owned(),
                    saved_to_source: false,
                    signatures,
                });
            }
        }

        let (version, loaded_len) = (entry.content_version, entry.loaded_len);
        // Several files write their bookmarks afresh, one each, which only
        // lopdf can: it rereads PDFium's bytes off the lock, then stages them.
        // So do an added file's pages left alone: PDFium's outline is still
        // the document's own, aimed at pages that may all be gone.
        let staging = match entry.save_as_layout() {
            None => match entry.resolved_outline_edits() {
                Some(edits) => Staging::EditedOutline(self.document_bytes(entry)?, edits),
                None => Staging::Staged(self.stage_document(entry, path, &operation)?),
            },
            Some((padding, nodes)) => {
                let bytes = self.document_bytes(entry)?;

                Staging::Outlined(self.padded(bytes, entry, &padding)?, nodes)
            }
        };

        // A copy-only document reaching here wrote somewhere other than its file.
        // Bound before the commit, under the lock that checked the destination;
        // a commit that fails puts the old binding back.
        let saved_to_source = !(copy_only && entry.source_path.is_some());
        let previous_source = entry.source_path.clone();
        if saved_to_source {
            entry.source_path = Some(path.to_path_buf());
        }
        let signatures = entry.signatures();

        drop(documents);

        let written = match staging {
            Staging::Staged(staged) => Ok(staged),
            Staging::Outlined(bytes, nodes) => outline::replace_outline(bytes, &nodes)
                .and_then(|bytes| StagedFile::holding_cancellable(path, &bytes, &operation)),
            Staging::EditedOutline(bytes, edits) => outline::apply_outline_edits(bytes, &edits)
                .and_then(|bytes| StagedFile::holding_cancellable(path, &bytes, &operation)),
        }
        .and_then(|staged| {
            if operation.is_cancelled() {
                Err(SAVE_CANCELLED_ERROR.into())
            } else {
                staged.commit()
            }
        });

        if let Err(error) = written {
            self.after_failed_commit(document_id, |entry| {
                if saved_to_source {
                    entry.source_path = previous_source;
                }
                if entry.content_version == version {
                    entry.loaded_len = loaded_len;
                }
            });

            return Err(error);
        }

        if saved_to_source {
            self.record_written(document_id, path);
        }

        Ok(ExportOutcome {
            path: path.to_string_lossy().into_owned(),
            saved_to_source,
            signatures,
        })
    }

    /// The bare write `save` and `export_to` share; test-only since the dialogs
    /// moved into the commands.
    #[cfg(test)]
    pub fn save_to(&self, document_id: u64, path: &Path) -> Result<(), String> {
        let operation = self.begin_operation(OperationTarget::Save(document_id));
        let _commits = self.lock_commits()?;
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        let staged = self.stage_document(entry, path, &operation)?;

        drop(documents);
        staged.commit()
    }

    fn lock_commits(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.commits
            .lock()
            .map_err(|_| "PDFium document store is unavailable".to_string())
    }

    /// A commit that never landed left the file as it was, so `undo` puts back
    /// what staging retired — the compress baseline only while no edit since
    /// has retired it anyway.
    fn after_failed_commit(&self, document_id: u64, undo: impl FnOnce(&mut OpenDocument)) {
        if let Ok(mut documents) = self.lock_documents() {
            if let Ok(entry) = open_entry_mut(&mut documents, document_id) {
                undo(entry);
            }
        }
    }

    /// Reloads off the document's saved bytes — the only place PDFium collects
    /// unreferenced objects — after a deletion only, for the extra memory copy.
    pub(super) fn collect_orphans(&self, entry: &mut OpenDocument) -> Result<(), String> {
        if !entry.needs_compaction {
            return Ok(());
        }

        entry.clean_snapshot = self.reread(entry)?;
        Ok(())
    }

    /// What a Save As of a document other files were added to writes, as
    /// bytes: its blank pages and its bookmarks a file at a time. `None` for a
    /// document of its own pages alone, whose bytes are PDFium's as they stand.
    /// Left as the reader's document is: no orphans collected, nothing bound.
    pub(super) fn combined_bytes(&self, entry: &OpenDocument) -> Option<Result<Vec<u8>, String>> {
        let (padding, nodes) = entry.save_as_layout()?;

        Some(
            entry
                .document
                .save_to_bytes()
                .map_err(|error| format!("PDFium could not write the document: {error}"))
                .and_then(|bytes| self.padded(bytes, entry, &padding))
                .and_then(|bytes| outline::replace_outline(bytes, &nodes)),
        )
    }

    /// `bytes` with a blank page after each page `padding` names, sized as
    /// that page shows and stamped with its planned page number when active:
    /// a copy's, so the reader's document keeps none.
    pub(super) fn padded(
        &self,
        bytes: Vec<u8>,
        entry: &OpenDocument,
        padding: &[usize],
    ) -> Result<Vec<u8>, String> {
        let sheets: Vec<_> = padding
            .iter()
            .map(|after| {
                let page_id = entry.page_ids.get(*after).copied();
                let shown = page_id
                    .and_then(|page_id| entry.page_geometry.get(&page_id))
                    .copied()
                    .unwrap_or(UNMEASURED_PAGE);
                let page_number = page_id.and_then(|page_id| {
                    entry
                        .owned_content
                        .as_ref()
                        .and_then(|state| state.padding_numbers.get(&page_id).cloned())
                });

                PaddingSheetSpec {
                    after: *after,
                    width: shown.width,
                    height: shown.height,
                    page_number,
                }
            })
            .collect();

        self.with_blank_pages(bytes, &sheets)
    }

    /// `bytes` with a blank page after each page index `sheets` names, in
    /// ascending order, stamped with any planned page number. Under the lock.
    pub(super) fn with_blank_pages(
        &self,
        bytes: Vec<u8>,
        sheets: &[PaddingSheetSpec],
    ) -> Result<Vec<u8>, String> {
        if sheets.is_empty() {
            return Ok(bytes);
        }

        let mut copy = self
            .pdfium
            .load_pdf_from_byte_vec(bytes, None)
            .map_err(|error| format!("PDFium could not reread the document: {error}"))?;
        let font = if sheets.iter().any(|sheet| sheet.page_number.is_some()) {
            let face = self.page_number_font_bytes()?;
            Some(
                copy.fonts_mut()
                    .load_true_type_from_bytes(face, true)
                    .map_err(|error| format!("PDFium rejected the page-number font: {error}"))?,
            )
        } else {
            None
        };

        // From the end, so each index still names the page it was taken for.
        for sheet in sheets.iter().rev() {
            let insert_at = sheet.after as PdfPageIndex + 1;
            let page = copy
                .pages_mut()
                .create_page_at_index(
                    PdfPagePaperSize::Custom(
                        PdfPoints::new(sheet.width),
                        PdfPoints::new(sheet.height),
                    ),
                    insert_at,
                )
                .map_err(|error| format!("PDFium could not add a blank page: {error}"))?;
            drop(page);

            if let (Some(font), Some(number)) = (font, &sheet.page_number) {
                owned_content::stamp_page_number_on_blank(&mut copy, insert_at, font, number)?;
            }
        }

        copy.save_to_bytes()
            .map_err(|error| format!("PDFium could not write the document: {error}"))
    }

    /// `stage_document`'s bytes, for a caller that rewrites them before they land.
    fn document_bytes(&self, entry: &mut OpenDocument) -> Result<Vec<u8>, String> {
        self.written(entry, |document| document.save_to_bytes())
    }

    /// A save's one step: collected of orphans first, and the file it reads
    /// from no longer the bytes first opened once PDFium has rewritten them.
    fn written<T>(
        &self,
        entry: &mut OpenDocument,
        write: impl FnOnce(&PdfDocument<'static>) -> Result<T, PdfiumError>,
    ) -> Result<T, String> {
        self.collect_orphans(entry)?;

        let written = write(&entry.document).map_err(|error| match error {
            PdfiumError::IoError(cause) => write_error(
                &cause,
                format!("PDFium could not write the document: {cause}"),
            ),
            error => format!("PDFium could not write the document: {error}"),
        })?;
        entry.loaded_len = None;

        Ok(written)
    }

    /// The one write path under every save and export, so their files come out
    /// identical — collected of orphans, and landed whole. Staged only: the
    /// caller commits once the documents lock is let go, so the fsync is no
    /// render's wait.
    pub(super) fn stage_document(
        &self,
        entry: &mut OpenDocument,
        path: &Path,
        operation: &OperationGuard<'_>,
    ) -> Result<StagedFile, String> {
        let mut staged = StagedFile::beside(path)?;
        let cancelled = Arc::clone(&operation.cancelled);

        let file = self
            .written(entry, |document| {
                let mut writer = CancellableWriter::new(staged.take_file(), move || {
                    cancelled.load(Ordering::Relaxed)
                });
                document.save_to_writer(&mut writer)?;
                writer.into_inner().map_err(PdfiumError::IoError)
            })
            .map_err(|error| {
                if operation.is_cancelled() {
                    SAVE_CANCELLED_ERROR.into()
                } else {
                    error
                }
            })?;

        staged.put_file(file);
        Ok(staged)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    #[test]
    fn cancellable_writer_buffers_and_aborts_when_cancelled() {
        let cancelled = AtomicBool::new(false);
        let mut out = Vec::new();
        {
            let mut writer = CancellableWriter::new(&mut out, || cancelled.load(Ordering::Relaxed));
            writer.write_all(b"hello ").unwrap();
            writer.write_all(b"world").unwrap();
            writer.finish().unwrap();
        }
        assert_eq!(out, b"hello world");

        cancelled.store(true, Ordering::Relaxed);
        let mut aborted_out = Vec::new();
        let err = {
            let mut writer =
                CancellableWriter::new(&mut aborted_out, || cancelled.load(Ordering::Relaxed));
            writer.write_all(b"should abort").unwrap_err()
        };
        assert_eq!(err.kind(), io::ErrorKind::Other);
        assert!(aborted_out.is_empty());
    }
}
