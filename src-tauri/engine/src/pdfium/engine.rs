use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard, OnceLock,
    },
};

use image::{imageops, metadata::Orientation, DynamicImage, ImageDecoder, RgbImage};
use pdfium_render::prelude::*;

use crate::convert::WordSuites;

use super::{
    font::{
        needs_embedded_font, page_number_face, regular_face, subset_for, system_embedded_face,
        OutlineCommand, TextOutlines, EMBEDDED_FACE_PROBE, FONT_MISSING_ERROR, PAGE_NUMBER_GLYPHS,
    },
    geometry::{
        a4_placement, annotation_color, annotation_covers, page_point_to_pdfium,
        page_rect_to_pdfium, page_rotation_degrees, quad_points_from_rect, union_rect,
        unrotated_page_size, visible_unrotated_box, within_page_range, A4_LONG_POINTS,
        A4_SHORT_POINTS, MAX_RECT_EFFECT_STRENGTH, MAX_TEXT_NOTE_CHARS, MAX_TEXT_NOTE_FONT_SIZE,
        MAX_TEXT_NOTE_LINES, MIN_RECT_EFFECT_STRENGTH, MIN_RECT_OPACITY, MIN_TEXT_NOTE_FONT_SIZE,
        MIN_TEXT_NOTE_OPACITY, TEXT_NOTE_BOUNDS_MARGIN, TEXT_NOTE_LINE_HEIGHT,
    },
    import_links::{without_unrewritten_links, Headed, LinkedAnnotations},
    library::bind_pdfium,
    outline::{self, OutlineNode},
    page_numbers::{
        is_blank_sample, page_number_center_in_box, page_number_display_box, page_number_style,
        DisplayBox, PaddingPageNumber, PageNumberAnchor, PageNumberStyle, PageNumbering,
        PageNumbersConfig, FONT_SIZE as PAGE_NUMBER_FONT_SIZE,
        SHADOW_LAYERS as PAGE_NUMBER_SHADOW_LAYERS, SHADOW_OFFSET as PAGE_NUMBER_SHADOW_OFFSET,
        WHITE_OUTLINE_WIDTH as PAGE_NUMBER_WHITE_OUTLINE_WIDTH,
    },
    size_limit_error,
    watermark::{
        add_document_object_count, watermark_font_size, watermark_placements, watermark_rotation,
        watermark_zebra_spacing, WatermarkConfig, WatermarkPlacement, WATERMARK_COLOR,
        WATERMARK_OPACITY, WATERMARK_REFERENCE_FONT_SIZE,
    },
    ExportOutcome, MergeSourceError, MergeSourceKind, PagePoint, PagePointsRect, PdfDocumentInfo,
    PdfOutlineItem, PdfPageInfo, PdfSearchMatch, PdfSearchOutcome, PdfSignatures,
    PdfStructureUpdate, PdfTextSpan, RectEffect, RectEffectKind, RectStyle, SignatureDecision,
    TextNoteStyle, MAX_PDF_BYTES,
};

pub(super) const POINTS_PER_INCH: f32 = 72.0;

const MIN_RENDER_WIDTH: i32 = 64;
const MAX_RENDER_WIDTH: i32 = 4096;
const MAX_RENDER_HEIGHT: i32 = 4096;
// Thumbnails are navigation targets, never read at full size, so they get a much
// tighter ceiling than a full page render: the page grid's largest cell (480 CSS
// pixels) on a display of twice the density.
const MAX_THUMBNAIL_WIDTH: i32 = 1024;
// Each quad is a PDFium call made under the lock every render waits on, and no
// page has this many runs of text.
const MAX_HIGHLIGHT_QUADS: usize = 8192;
// A search holds the one PDFium lock this many pages at a time, so a render
// waits for a few pages of search at most, never for the whole document.
const SEARCH_PAGES_PER_LOCK: usize = 8;
// A search term arrives from the WebView and becomes a UTF-16 allocation in
// PDFium, so bound it first; this length is already far past a useful query.
const MAX_SEARCH_CHARS: usize = 256;
// Bound what one IPC response and the WebView's highlight map can retain. The
// separate rectangle ceiling covers pathological wrapped occurrences too.
const MAX_SEARCH_MATCHES: usize = 10_000;
const MAX_SEARCH_RECTS: usize = 50_000;
// Matched on the extension because the workspace must sort a dropped file before
// anything reads it; the bytes are still header-checked when decoded.
pub const MERGE_IMAGE_EXTENSIONS: [&str; 8] =
    ["bmp", "gif", "jpeg", "jpg", "png", "tif", "tiff", "webp"];

#[derive(Debug, PartialEq)]
struct DisplayRect {
    height: f32,
    left: f32,
    top: f32,
    width: f32,
}

/// Where an unrotated, top-left page rectangle lands after the PDF's intrinsic
/// clockwise rotation. The page bitmap is in this displayed space.
fn rect_in_display_space(
    rect: &PagePointsRect,
    unrotated_width: f32,
    unrotated_height: f32,
    rotation: f32,
) -> DisplayRect {
    match rotation as i32 {
        90 => DisplayRect {
            height: rect.width,
            left: unrotated_height - (rect.top + rect.height),
            top: rect.left,
            width: rect.height,
        },
        180 => DisplayRect {
            height: rect.height,
            left: unrotated_width - (rect.left + rect.width),
            top: unrotated_height - (rect.top + rect.height),
            width: rect.width,
        },
        270 => DisplayRect {
            height: rect.width,
            left: rect.top,
            top: unrotated_width - (rect.left + rect.width),
            width: rect.height,
        },
        _ => DisplayRect {
            height: rect.height,
            left: rect.left,
            top: rect.top,
            width: rect.width,
        },
    }
}

struct OpenDocument {
    document: PdfDocument<'static>,
    /// Shares the PDFium reader's bytes while they still reflect every edit.
    clean_snapshot: Option<DocumentSnapshot>,
    page_undo: Option<page_undo::PageUndo>,
    /// Position -> stable page id. Ids are never reused within a session,
    /// which is what lets every id-keyed map below survive structure operations.
    page_ids: Vec<u64>,
    next_page_id: u64,
    /// Geometry memo keyed by stable id — otherwise an `FPDF_LoadPage` per page
    /// on every edit. Rotation retires an entry; a deleted page's survives undo.
    page_geometry: HashMap<u64, PdfPageInfo>,
    /// Deleted pages awaiting undo, keyed by their history entry; an occupied
    /// key is replaced, a redo of that entry stashing the same logical pages.
    stashes: HashMap<u64, PageStash>,
    /// Page-number states saved before a page-numbers command, keyed by its
    /// history entry id, so an undo restores exact per-page stamps even across
    /// earlier structure edits.
    page_number_stashes: HashMap<u64, owned_content::PageNumbersSnapshot>,
    /// Per page, this session's mark ids in annotation order. PDFium appends,
    /// so they form the annotation tail; a removal must never reach past it.
    marks: HashMap<u64, Vec<u64>>,
    /// Ids for the marks above, never reused within a session, so an id the
    /// frontend still holds cannot come to name a different mark.
    next_mark_id: u64,
    /// Monotonic per-page version: rectangle effects release the PDFium lock
    /// while processing pixels, and this detects a page that changed meanwhile.
    revisions: HashMap<u64, u64>,
    /// The length of the bytes this document was opened from, while its
    /// content still matches them: the compress dialog's baseline. PDFium's
    /// rewrite can differ widely from a file with object streams, so measuring
    /// against it could promise savings the copy never has. Retired by every
    /// content change and every write, after which the rewrite is the file.
    loaded_len: Option<u64>,
    /// Bumped by every content change, so work done outside the PDFium lock
    /// can tell whether the document it measured still stands.
    content_version: u64,
    /// The compress dialog's reusable work for `content_version`: PDFium's
    /// rewrite, where images are drawn, and the latest output. Retired with
    /// every content change, and released when the dialog closes.
    compress_cache: Option<compress::CompressCache>,
    /// Page ids of copies of pages carrying a watermark or page numbers, still
    /// present: those are ordinary content now, out of the layers' reach, so the
    /// document may only export to a copy while any remain.
    merged_page_ids: HashSet<u64>,
    /// The file a save writes back over; `None` for opened-from-bytes, whose
    /// first export adopts its destination as the source.
    source_path: Option<PathBuf>,
    /// `source_path` as this document last read or wrote it: what tells an
    /// open of the file again that something else has written it since.
    source_fingerprint: Option<Fingerprint>,
    /// The image or Word file a converted document was made from, as it stood
    /// when the conversion began; dropped once a Save As binds it to a PDF.
    converted_from: Option<OpenedFile>,
    /// Set by a deletion: PDFium leaves the removed content's references behind
    /// until a save-and-reload collects them, so the next write takes that route.
    needs_compaction: bool,
    owned_content: Option<OwnedContentState>,
    /// The file this document opened from, while every signature in it was
    /// intact: kept past a rebinding, so no write ever lands on it.
    signed_original: Option<OpenedFile>,
    /// As PDFium counted them at the open.
    signature_count: usize,
    /// Pages showing a signature widget, which their thumbnails mark; they
    /// follow their pages, and a flatten in place clears them.
    signed_page_ids: HashSet<u64>,
    signature_decision: Option<SignatureDecision>,
    signatures_flattened: bool,
    /// The files the pages came in with, once one was added to the document.
    sections: Option<sections::SectionBook>,
    /// Pages an added file brought in, and copies of them: while any remain,
    /// the document is no longer its file alone, and a save may not replace it.
    foreign_page_ids: HashSet<u64>,
    /// Signed files added here, as `signed_original` is kept: their sources
    /// are released once read in, and no write may land on them still.
    signed_added: Vec<PathBuf>,
    /// What a copy of its pages may have to drop (`import_links`).
    linked: LinkedAnnotations,
    /// In-memory edits and deletions to the document's own outline, applied
    /// via `lopdf` when writing bytes (`save`, `export_to`, `compress`).
    outline_edits: Option<Vec<outline::EditableOutlineItem>>,
    /// Deleted bookmark subtrees awaiting undo, keyed by history entry id.
    bookmark_stashes: HashMap<u64, bookmarks::BookmarkStash>,
}

impl OpenDocument {
    /// Resolves a 1-based page number to its stable id; doubles as the
    /// page-number validation every command needs.
    fn page_id(&self, page_number: i32) -> Result<u64, String> {
        page_index(page_number, self.page_ids.len())
            .map(|index| self.page_ids[index])
            .ok_or_else(|| format!("page {page_number} does not exist"))
    }

    fn record_mark(&mut self, page_id: u64) -> u64 {
        let mark_id = self.next_mark_id;

        self.next_mark_id += 1;
        self.marks.entry(page_id).or_default().push(mark_id);
        self.bump_page_revision(page_id);

        mark_id
    }

    /// A mark's page id, 1-based number, and tail position; an id the session
    /// never made has no place, which refuses one the WebView made up.
    fn locate_mark(&self, mark_id: u64) -> Result<(u64, i32, usize), String> {
        self.page_ids
            .iter()
            .enumerate()
            .find_map(|(index, page_id)| {
                let position = self
                    .marks
                    .get(page_id)?
                    .iter()
                    .position(|id| *id == mark_id)?;

                Some((*page_id, index as i32 + 1, position))
            })
            .ok_or_else(|| format!("mark {mark_id} is not one of this session's"))
    }

    /// Bumps a page's revision: content changed, so an effect captured before
    /// must fail its check.
    fn bump_page_revision(&mut self, page_id: u64) {
        *self.revisions.entry(page_id).or_insert(0) += 1;
        self.content_changed();
    }

    /// Bumps every page's revision so an effect captured before a structure
    /// change fails its check: no capture survives a permuted page list.
    fn invalidate_all_page_revisions(&mut self) {
        for &page_id in &self.page_ids {
            *self.revisions.entry(page_id).or_insert(0) += 1;
        }
        self.content_changed();
    }

    /// Bound to the signed file it opened from: saving would rewrite it,
    /// breaking every signature.
    fn bound_to_signed_original(&self) -> bool {
        self.signed_original.as_ref().is_some_and(|original| {
            self.source_path
                .as_deref()
                .is_some_and(|source| same_file(source, &original.path))
        })
    }

    fn content_changed(&mut self) {
        self.clean_snapshot = None;
        self.page_undo = None;
        self.loaded_len = None;
        self.content_version += 1;
        self.compress_cache = None;
    }
}

fn open_entry(
    documents: &HashMap<u64, OpenDocument>,
    document_id: u64,
) -> Result<&OpenDocument, String> {
    documents
        .get(&document_id)
        .ok_or_else(|| "PDF document is no longer open".to_string())
}

fn open_entry_mut(
    documents: &mut HashMap<u64, OpenDocument>,
    document_id: u64,
) -> Result<&mut OpenDocument, String> {
    documents
        .get_mut(&document_id)
        .ok_or_else(|| "PDF document is no longer open".to_string())
}

/// What a cancellable operation works on. A merge names no document until it
/// has built one, so it and the Word conversions are named by a scope the host
/// chooses: whatever a Stop, or giving up on a request, is meant to reach.
#[derive(Clone, PartialEq, Eq)]
pub enum OperationTarget {
    Document(u64),
    /// A save or Save As writing to disk, stopped only by the document's
    /// close: a Stop meant for a rebuild queued behind it must not reach it.
    Save(u64),
    Archive(u64),
    Search(u64),
    /// A compressed copy being written, whose page loop must stop when the
    /// reader walks away from the dialog.
    Compress(u64),
    /// The dialog's size estimates, apart from the export: a dialog stopping
    /// its superseded estimates must never stop a copy already being written.
    CompressEstimate(u64),
    /// The Word→PDF conversions behind a merge inspection, by scope, which
    /// can outlast a reader's patience alone; a merge's stay under its own
    /// target.
    Convert(String),
    /// A Word document opened on its own, apart from an inspection's: both may
    /// run in one scope, and neither's Stop is meant for the other.
    OpenConverted(String),
}

struct RunningOperation {
    cancelled: Arc<AtomicBool>,
    target: OperationTarget,
}

/// Lists an operation while it runs, retiring it on every way out. The flag is
/// read between pages, which is what makes a long rebuild interruptible.
struct OperationGuard<'a> {
    cancelled: Arc<AtomicBool>,
    id: u64,
    operations: &'a Mutex<HashMap<u64, RunningOperation>>,
}

/// Poisoning must not be fatal here: the list is bookkeeping, and refusing it
/// would leave every later run uninterruptible.
fn lock_operations(
    operations: &Mutex<HashMap<u64, RunningOperation>>,
) -> MutexGuard<'_, HashMap<u64, RunningOperation>> {
    operations
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl OperationGuard<'_> {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }
}

impl Drop for OperationGuard<'_> {
    fn drop(&mut self) {
        lock_operations(self.operations).remove(&self.id);
    }
}

pub struct PdfiumEngine {
    pdfium: &'static Pdfium,
    /// The open documents, and the lock serializing PDFium itself: it is not
    /// thread-safe, so hold this across *all* PDFium work, opening included.
    documents: Mutex<HashMap<u64, OpenDocument>>,
    /// Held from a save's staging through its commit, which lands off
    /// `documents`: two writes to one file then land in the order they were
    /// staged, never an older one over a newer.
    commits: Mutex<()>,
    next_document_id: AtomicU64,
    /// Every place the downloadable fallback face may be, in trial order.
    fallback_font_candidates: Vec<PathBuf>,
    /// The fallback face's static Regular instance, resolved on first use and
    /// kept — most sessions never fetch the ~17 MB source it is cut from.
    fallback_font: OnceLock<Vec<u8>>,
    /// The system's own sans pinned to Regular, or `None` where nothing on this
    /// machine can be embedded; resolved once, a scan of every installed face.
    system_face: OnceLock<Option<(Vec<u8>, usize)>>,
    page_number_font: OnceLock<Vec<u8>>,
    /// The cancel flags of long operations now running, behind a lock of their
    /// own: the operation a cancel must reach holds `documents` for its whole run.
    operations: Mutex<HashMap<u64, RunningOperation>>,
    next_operation_id: AtomicU64,
    word: crate::convert::WordConverter,
    /// Files read for the pages documents add, every window's. Taken only
    /// while `documents` is held, or alone without touching a document.
    sources: Mutex<file_sources::FileSources>,
    /// Apart from the store, so a release can mark its cutoff without a lock.
    next_source_id: AtomicU64,
    /// Snapshot PDFs alive for active print jobs; always accessed while
    /// `documents` is held so PDFium calls remain serialized.
    print_jobs: Mutex<HashMap<u64, PdfDocument<'static>>>,
    next_print_job_id: AtomicU64,
}

/// Where the host keeps what the engine loads and writes. The host alone knows
/// its own install layout, so it resolves these; none need exist yet.
pub struct EnginePaths {
    /// PDFium's library, in trial order.
    pub library_candidates: Vec<PathBuf>,
    /// The SHA-256 a candidate must have to be loaded; `None` loads the first
    /// that binds.
    pub library_sha256: Option<[u8; 32]>,
    /// The fallback face, in trial order.
    pub fallback_font_candidates: Vec<PathBuf>,
    /// Where Word conversions run, a directory per process beneath it. `None`
    /// fails every conversion.
    pub conversion_root: Option<PathBuf>,
    /// Roots earlier releases converted under: swept of stale runs, never written.
    pub retired_conversion_roots: Vec<PathBuf>,
}

impl PdfiumEngine {
    pub fn new(paths: EnginePaths, word_suites: WordSuites) -> Result<Self, String> {
        let bindings = bind_pdfium(&paths.library_candidates, paths.library_sha256.as_ref())?;
        let pdfium = Box::leak(Box::new(Pdfium::new(bindings)));

        Ok(Self {
            pdfium,
            documents: Mutex::new(HashMap::new()),
            commits: Mutex::new(()),
            next_document_id: AtomicU64::new(1),
            // Absent is not fatal here: it only fails the first note that needs
            // it, so a missing font cannot stop the app from opening PDFs.
            fallback_font_candidates: paths.fallback_font_candidates,
            fallback_font: OnceLock::new(),
            system_face: OnceLock::new(),
            page_number_font: OnceLock::new(),
            operations: Mutex::new(HashMap::new()),
            next_operation_id: AtomicU64::new(1),
            word: crate::convert::WordConverter::new(
                paths.conversion_root,
                &paths.retired_conversion_roots,
                word_suites,
            ),
            sources: Mutex::default(),
            next_source_id: AtomicU64::new(1),
            print_jobs: Mutex::default(),
            next_print_job_id: AtomicU64::new(1),
        })
    }

    pub fn remove_conversion_files(&self) {
        self.word.remove_run_dir();
    }

    /// Whether any office suite can convert Word documents: detected passively
    /// on the first ask, never by starting one.
    pub fn word_conversion_available(&self) -> bool {
        self.word.available()
    }

    /// Locks the store — and with it PDFium itself — behind the one wording
    /// for a poisoned lock.
    fn lock_documents(&self) -> Result<MutexGuard<'_, HashMap<u64, OpenDocument>>, String> {
        self.documents
            .lock()
            .map_err(|_| "PDFium document store is unavailable".to_string())
    }

    /// The same store without waiting: a caller that must not queue behind a
    /// running edit — the save dialog's default folder — takes `None` instead.
    fn try_lock_documents(&self) -> Option<MutexGuard<'_, HashMap<u64, OpenDocument>>> {
        self.documents.try_lock().ok()
    }

    /// Lists a cancellable operation and hands back its guard. Called *before*
    /// the documents lock, so a cancel arriving while queued is still seen.
    fn begin_operation(&self, target: OperationTarget) -> OperationGuard<'_> {
        let cancelled = Arc::new(AtomicBool::new(false));
        let id = self.next_operation_id.fetch_add(1, Ordering::Relaxed);

        lock_operations(&self.operations).insert(
            id,
            RunningOperation {
                cancelled: Arc::clone(&cancelled),
                target,
            },
        );

        OperationGuard {
            cancelled,
            id,
            operations: &self.operations,
        }
    }

    /// Flags every operation on `target` to stop, answering whether one
    /// listened. Takes no document lock — the operation it stops holds it.
    pub fn cancel_operation(&self, target: OperationTarget) -> bool {
        let operations = lock_operations(&self.operations);
        let mut asked = false;

        for operation in operations.values() {
            if operation.target == target {
                operation.cancelled.store(true, Ordering::Relaxed);
                asked = true;
            }
        }

        asked
    }

    /// A scope's conversions have nowhere to land once the host lets it go;
    /// a Word suite would otherwise run on for minutes.
    pub fn cancel_scope_work(&self, scope: &str) {
        self.cancel_operation(OperationTarget::Convert(scope.to_string()));
        self.cancel_operation(OperationTarget::OpenConverted(scope.to_string()));
    }

    /// Cancel first so closing a document does not wait for its entire rebuild.
    pub fn cancel_document_work(&self, document_id: u64) {
        self.cancel_operation(OperationTarget::Document(document_id));
        self.cancel_operation(OperationTarget::Save(document_id));
        self.cancel_operation(OperationTarget::Search(document_id));
        self.cancel_operation(OperationTarget::Archive(document_id));
        self.cancel_operation(OperationTarget::Compress(document_id));
        self.cancel_operation(OperationTarget::CompressEstimate(document_id));
    }

    /// A new one-page A4 document, built in memory: no file of its own, so a
    /// save has nowhere to write until an export adopts a destination.
    pub fn create_blank(&self) -> Result<PdfDocumentInfo, String> {
        let bytes = {
            // PDFium work like any other, so under the store's lock — given
            // back before `open_with_source` takes it again.
            let _documents = self.lock_documents()?;
            let mut document = self
                .pdfium
                .create_new_pdf()
                .map_err(|error| format!("PDFium could not create a document: {error}"))?;
            let page = document
                .pages_mut()
                .create_page_at_end(PdfPagePaperSize::a4())
                .map_err(|error| format!("PDFium could not create the first page: {error}"))?;

            drop(page);

            document
                .save_to_bytes()
                .map_err(|error| format!("PDFium could not build the new document: {error}"))?
        };

        self.open_with_source(bytes, None)
    }

    pub fn open(&self, bytes: Vec<u8>) -> Result<PdfDocumentInfo, String> {
        self.open_with_source(bytes, None)
    }

    pub fn open_from_path(&self, path: PathBuf) -> Result<PdfDocumentInfo, String> {
        let (bytes, fingerprint) = read_pdf_file(&path)?;

        self.open_with_source(bytes, Some(OpenedFile { path, fingerprint }))
    }

    /// An image or a Word document opened as its converted PDF. Built in
    /// memory with no source binding, like `create_blank`: the file behind it
    /// is only ever read, so there is no destination for approval to guard.
    pub fn open_converted(&self, scope: &str, path: PathBuf) -> Result<PdfDocumentInfo, String> {
        // Before the read: a change made while converting is one the document
        // never saw, and an open of the file again must find it changed.
        let before = fingerprint(&path);
        let document = self.convert_and_open(scope, &path)?;

        if let Some(fingerprint) = before {
            if let Some(entry) = self
                .lock_documents()
                .ok()
                .as_deref_mut()
                .and_then(|documents| documents.get_mut(&document.id()))
            {
                entry.converted_from = Some(OpenedFile { path, fingerprint });
            }
        }

        Ok(document)
    }

    fn convert_and_open(&self, scope: &str, path: &Path) -> Result<PdfDocumentInfo, String> {
        if is_merge_image(path) {
            // Decoded before the lock: a decode is no PDFium work.
            let image = read_image(path)?;
            let bytes = {
                let _documents = self.lock_documents()?;
                let document = image_page_document(self.pdfium, &image, path)?;

                document
                    .save_to_bytes()
                    .map_err(|error| format!("PDFium could not build the image's PDF: {error}"))?
            };

            return self.open_with_source(bytes, None);
        }

        if crate::convert::is_word_document(path) {
            // Stoppable like an inspection of the same file: an office suite's
            // startup is seconds the open flow must be able to walk away from.
            let entry = {
                let operation =
                    self.begin_operation(OperationTarget::OpenConverted(scope.to_string()));
                let cancelled = || operation.is_cancelled();

                self.resolve_word_documents(&[path.to_path_buf()], true, &cancelled, &mut || {})
                    .into_iter()
                    .next()
            };

            return match entry {
                Some(crate::convert::Entry::Converted(pdf)) => {
                    self.open_with_source(read_pdf_bytes(&pdf)?, None)
                }
                Some(crate::convert::Entry::Failed(error)) => Err(format!(
                    "{} could not be converted: {error}",
                    path.display()
                )),
                _ => Err(format!("{} is not a convertible source", path.display())),
            };
        }

        Err(format!("{} is not a convertible source", path.display()))
    }

    fn open_with_source(
        &self,
        bytes: Vec<u8>,
        source: Option<OpenedFile>,
    ) -> Result<PdfDocumentInfo, String> {
        self.open_marked(bytes, source, &[])
    }

    /// `copy_only[i]` marks page `i + 1` a copy the document may not be saved
    /// over a file with, recorded with the open rather than after it.
    fn open_marked(
        &self,
        bytes: Vec<u8>,
        source: Option<OpenedFile>,
        copy_only: &[bool],
    ) -> Result<PdfDocumentInfo, String> {
        if bytes.is_empty() {
            return Err("PDF file is empty".into());
        }

        if bytes.len() > MAX_PDF_BYTES {
            return Err(size_limit_error());
        }

        // Before PDFium is touched, not just around the insert: reading the new
        // document's pages and bookmarks is PDFium work like any other.
        let bytes_len = bytes.len() as u64;
        let had_header = io::has_pdf_header(&bytes);
        let mut documents = self.lock_documents()?;
        let (document, clean_snapshot) = DocumentSnapshot::new(bytes)
            .load(self.pdfium)
            .map_err(|error| io::open_error(had_header, error))?;
        let DocumentLayout {
            num_pages,
            mut pages,
            outline,
            linked,
        } = document_layout(&document);
        let source_path = source.as_ref().map(|source| source.path.clone());
        let source_fingerprint = source.as_ref().map(|source| source.fingerprint);
        let scan = signatures::SignatureScan::of(&document);
        let signed_pages = signatures::mark_signature_pages(&scan, &document, &mut pages);
        let id = self.next_document_id.fetch_add(1, Ordering::Relaxed);
        let path = source_path
            .as_deref()
            .map(|path| path.to_string_lossy().into_owned());
        let merged_page_ids: HashSet<u64> = (0..num_pages as u64)
            .filter(|&page_id| copy_only.get(page_id as usize) == Some(&true))
            .collect();
        let has_merged_pages = !merged_page_ids.is_empty();

        documents.insert(
            id,
            OpenDocument {
                document,
                clean_snapshot,
                page_undo: None,
                marks: HashMap::new(),
                merged_page_ids,
                needs_compaction: false,
                next_mark_id: 1,
                next_page_id: num_pages as u64,
                owned_content: None,
                page_geometry: (0..num_pages as u64).zip(pages.iter().copied()).collect(),
                page_ids: (0..num_pages as u64).collect(),
                loaded_len: Some(bytes_len),
                content_version: 0,
                compress_cache: None,
                converted_from: None,
                revisions: HashMap::new(),
                signature_count: scan.count(),
                signed_page_ids: signed_pages.iter().map(|&index| index as u64).collect(),
                signature_decision: None,
                signatures_flattened: false,
                signed_original: None,
                source_fingerprint,
                source_path,
                stashes: HashMap::new(),
                page_number_stashes: HashMap::new(),
                sections: None,
                foreign_page_ids: HashSet::new(),
                signed_added: Vec::new(),
                linked,
                outline_edits: None,
                bookmark_stashes: HashMap::new(),
            },
        );
        drop(documents);

        // Off the lock: the file may sit on slow storage. Until its id is
        // answered no command names the document, so protection lands in time.
        let mut intact = false;

        if let Some(file) = source.filter(|file| scan.intact_in(file)) {
            if let Some(entry) = self
                .lock_documents()
                .ok()
                .as_deref_mut()
                .and_then(|documents| documents.get_mut(&id))
            {
                entry.signed_original = Some(file);
                intact = true;
            }
        }

        Ok(PdfDocumentInfo {
            id,
            num_pages,
            pages,
            // A document opens as its file alone, cut where its own bookmarks go.
            splits_by_bookmarks: archive_export::splits_at_bookmarks(&outline, num_pages),
            outline,
            path,
            has_merged_pages,
            has_foreign_pages: false,
            sections: Vec::new(),
            padding: Vec::new(),
            file_options: None,
            signatures: scan.summary(intact),
        })
    }

    /// Every render queues on the one documents lock, so only PDFium's work
    /// and a copy of its buffer happen under it; the conversion comes after.
    fn render_rgb(
        &self,
        document_id: u64,
        page_number: i32,
        width: i32,
        max_width: i32,
    ) -> Result<RgbImage, String> {
        if !(MIN_RENDER_WIDTH..=max_width).contains(&width) {
            return Err(format!(
                "render width must be between {MIN_RENDER_WIDTH} and {max_width} pixels"
            ));
        }

        let raw = {
            let documents = self.lock_documents()?;
            let entry = open_entry(&documents, document_id)?;

            entry.page_id(page_number)?;

            let page = entry
                .document
                .pages()
                .get(page_number - 1)
                .map_err(|error| format!("PDFium could not load page {page_number}: {error}"))?;
            Self::render_page_raw(&page, width, max_width)?
        };

        raw.into_rgb()
    }

    fn render_page_raw(
        page: &PdfPage<'_>,
        width: i32,
        max_width: i32,
    ) -> Result<RawBitmap, String> {
        let render_config = PdfRenderConfig::new()
            .set_target_width(width)
            .set_maximum_width(max_width)
            .set_maximum_height(MAX_RENDER_HEIGHT)
            .render_annotations(true)
            .render_form_data(true)
            // What `RawBitmap::into_rgb` reads; pdfium-render's default, stated.
            .set_reverse_byte_order(true);
        let bitmap = page
            .render_with_config(&render_config)
            .map_err(|error| format!("PDFium could not render the page: {error}"))?;

        RawBitmap::copy_of(&bitmap)
    }

    #[cfg(test)]
    fn render_bitmap(
        &self,
        document_id: u64,
        page_number: i32,
        width: i32,
        max_width: i32,
    ) -> Result<DynamicImage, String> {
        self.render_rgb(document_id, page_number, width, max_width)
            .map(DynamicImage::ImageRgb8)
    }

    /// Pixels, not a file format: how a page travels to the screen is the
    /// host's to choose, and it encodes them off the documents lock.
    pub fn render_page(
        &self,
        document_id: u64,
        page_number: i32,
        width: i32,
    ) -> Result<RgbImage, String> {
        self.render_rgb(document_id, page_number, width, MAX_RENDER_WIDTH)
    }

    pub fn render_thumbnail(
        &self,
        document_id: u64,
        page_number: i32,
        width: i32,
    ) -> Result<RgbImage, String> {
        self.render_rgb(document_id, page_number, width, MAX_THUMBNAIL_WIDTH)
    }

    pub fn search_text(&self, document_id: u64, query: &str) -> Result<PdfSearchOutcome, String> {
        // Rejected before normalization allocates a second string. The field has
        // a maxlength, but commands are callable directly and enforce their own.
        if query.chars().nth(MAX_SEARCH_CHARS).is_some() {
            return Err(format!(
                "a PDF search term may contain at most {MAX_SEARCH_CHARS} characters"
            ));
        }

        // Collapsed so a phrase pasted with a line break behaves like one typed
        // with a space; PDFium matches across its own line breaks the same way.
        let query = query.split_whitespace().collect::<Vec<_>>().join(" ");

        if query.is_empty() {
            return Err("a PDF search needs some text".into());
        }

        // A lock let go and taken straight back is usually taken back by this
        // thread, ahead of the render woken for it; a yield gives that its turn.
        self.search_in_batches(
            document_id,
            &query,
            SEARCH_PAGES_PER_LOCK,
            &mut std::thread::yield_now,
        )
    }

    /// The pass behind `search_text`, `between` running each time the lock is
    /// let go — a test's way into the gap a render or an edit takes.
    fn search_in_batches(
        &self,
        document_id: u64,
        query: &str,
        pages_per_lock: usize,
        between: &mut dyn FnMut(),
    ) -> Result<PdfSearchOutcome, String> {
        // Register before taking the one PDFium lock. A replacement search can
        // therefore stop this one even while it is queued behind another job.
        let operation = self.begin_operation(OperationTarget::Search(document_id));
        let options = PdfSearchOptions::new();
        let mut matches = Vec::new();
        let mut rectangle_count = 0usize;
        let mut next_page = 0usize;
        let mut searched_version = None;

        loop {
            if operation.is_cancelled() {
                return Ok(PdfSearchOutcome {
                    cancelled: true,
                    limit_reached: false,
                    matches: Vec::new(),
                });
            }

            let documents = self.lock_documents()?;
            let entry = open_entry(&documents, document_id)?;

            // An edit landed while the lock was let go: what was found may name
            // pages that have since moved or changed, so the pass starts over.
            if searched_version.is_some_and(|version| version != entry.content_version) {
                matches.clear();
                rectangle_count = 0;
                next_page = 0;
            }

            searched_version = Some(entry.content_version);
            let batch_end = (next_page + pages_per_lock).min(entry.page_ids.len());

            for page_index in next_page..batch_end {
                if operation.is_cancelled() {
                    return Ok(PdfSearchOutcome {
                        cancelled: true,
                        limit_reached: false,
                        matches: Vec::new(),
                    });
                }

                let page_number = page_index as i32 + 1;
                let page = entry
                    .document
                    .pages()
                    .get(page_index as i32)
                    .map_err(|error| {
                        format!("PDFium could not load page {page_number} for search: {error}")
                    })?;
                let (origin_x, origin_y, _, visible_height) = visible_unrotated_box(&page);
                let text = page.text().map_err(|error| {
                    format!("PDFium could not read text on page {page_number}: {error}")
                })?;
                let search = text.search(query, &options).map_err(|error| {
                    format!("PDFium could not search page {page_number}: {error}")
                })?;

                for result in search.iter(PdfSearchDirection::SearchForward) {
                    let rects = result
                        .iter()
                        .filter_map(|segment| {
                            let bounds = segment.bounds();
                            let left = bounds.left().value;
                            let top = bounds.top().value;
                            let width = bounds.right().value - left;
                            let height = top - bounds.bottom().value;

                            (width > 0.0 && height > 0.0).then_some(PagePointsRect {
                                left: left - origin_x,
                                top: (origin_y + visible_height) - top,
                                width,
                                height,
                            })
                        })
                        .collect::<Vec<_>>();

                    if rects.is_empty() {
                        continue;
                    }

                    if matches.len() >= MAX_SEARCH_MATCHES
                        || rectangle_count.saturating_add(rects.len()) > MAX_SEARCH_RECTS
                    {
                        return Ok(PdfSearchOutcome {
                            cancelled: false,
                            limit_reached: true,
                            matches,
                        });
                    }

                    rectangle_count += rects.len();
                    matches.push(PdfSearchMatch { page_number, rects });
                }
            }

            if batch_end >= entry.page_ids.len() {
                return Ok(PdfSearchOutcome {
                    cancelled: false,
                    limit_reached: false,
                    matches,
                });
            }

            next_page = batch_end;
            drop(documents);
            between();
        }
    }

    /// The page's text as PDFium reconstructs it, line breaks included — unlike
    /// the spans, positioned layout runs no reader would want on a clipboard.
    pub fn extract_plain_text(&self, document_id: u64, page_number: i32) -> Result<String, String> {
        let documents = self.lock_documents()?;
        let entry = open_entry(&documents, document_id)?;

        entry.page_id(page_number)?;

        let page = entry
            .document
            .pages()
            .get(page_number - 1)
            .map_err(|error| format!("PDFium could not load page {page_number}: {error}"))?;
        let text = page.text().map_err(|error| {
            format!("PDFium could not read text on page {page_number}: {error}")
        })?;

        Ok(text.all())
    }

    pub fn extract_text(
        &self,
        document_id: u64,
        page_number: i32,
    ) -> Result<Vec<PdfTextSpan>, String> {
        let documents = self.lock_documents()?;
        let entry = open_entry(&documents, document_id)?;

        entry.page_id(page_number)?;

        let page = entry
            .document
            .pages()
            .get(page_number - 1)
            .map_err(|error| format!("PDFium could not load page {page_number}: {error}"))?;
        let (origin_x, origin_y, _, visible_height) = visible_unrotated_box(&page);
        let runs = text_runs::page_runs(self.pdfium.bindings(), &page).map_err(|error| {
            format!("PDFium could not read text on page {page_number}: {error}")
        })?;
        let mut spans = Vec::new();

        for run in runs {
            if run.text.is_empty() {
                continue;
            }

            let bounds = run.bounds;
            let width = bounds.right - bounds.left;
            let height = bounds.top - bounds.bottom;

            if !(width > 0.0 && height > 0.0) {
                continue;
            }

            spans.push(PdfTextSpan {
                text: run.text,
                left: bounds.left - origin_x,
                // PDFium uses a bottom-left origin; flip to top-left for the DOM.
                top: (origin_y + visible_height) - bounds.top,
                width,
                height,
            });
        }

        Ok(spans)
    }

    fn system_face(&self) -> Option<&(Vec<u8>, usize)> {
        self.system_face
            .get_or_init(|| system_embedded_face(EMBEDDED_FACE_PROBE))
            .as_ref()
    }

    fn fallback_font_file(&self) -> Option<&Path> {
        self.fallback_font_candidates
            .iter()
            .find(|path| path.is_file())
            .map(PathBuf::as_path)
    }

    fn fallback_font_bytes(&self) -> Result<&[u8], String> {
        if let Some(bytes) = self.fallback_font.get() {
            return Ok(bytes);
        }

        // The one failure a reader can act on, so it travels as itself: the
        // frontend turns exactly this string into the offer to fetch the face.
        let path = self
            .fallback_font_file()
            .ok_or_else(|| FONT_MISSING_ERROR.to_string())?;
        let source = fs::read(path)
            .map_err(|error| format!("the fallback font could not be read: {error}"))?;
        let (bytes, _) = regular_face(&source, 0)?;

        // Two notes can resolve at once; whichever stores first wins, and both
        // then see the same Regular instance.
        let _ = self.fallback_font.set(bytes);

        self.fallback_font
            .get()
            .map(Vec::as_slice)
            .ok_or_else(|| "the fallback font could not be cached".to_string())
    }

    /// The system's sans first, then the downloaded fallback. Neither is held
    /// to covering `text`: a missing glyph draws boxes rather than refusing.
    fn embedded_face_subset(&self, text: &str) -> Result<Vec<u8>, String> {
        if let Some((bytes, index)) = self.system_face() {
            return subset_for(bytes, *index, text);
        }

        match self.fallback_font_bytes() {
            Ok(bytes) => subset_for(bytes, 0, text),
            // "Outside Latin-1" is not "Chinese": a sans drawing Cyrillic or
            // kana serves this run without fetching a 17 MB face; never cached.
            Err(missing) => {
                let (bytes, index) = system_embedded_face(text).ok_or(missing)?;

                subset_for(&bytes, index, text)
            }
        }
    }

    /// Resolved once and kept, already cut to the label's glyphs. The fallback
    /// for a refusing host keeps the chain's own error, not the fetch's.
    fn page_number_font_bytes(&self) -> Result<&[u8], String> {
        if let Some(bytes) = self.page_number_font.get() {
            return Ok(bytes);
        }

        let face = match page_number_face() {
            Ok(face) => face,
            Err(missing) => self
                .fallback_font_bytes()
                .and_then(|fallback| subset_for(fallback, 0, PAGE_NUMBER_GLYPHS))
                .map_err(|_| missing)?,
        };

        let _ = self.page_number_font.set(face);

        self.page_number_font
            .get()
            .map(Vec::as_slice)
            .ok_or_else(|| "the page-number font could not be cached".to_string())
    }

    pub fn close(&self, document_id: u64) -> Result<(), String> {
        self.lock_documents()?.remove(&document_id);

        Ok(())
    }
}

/// Kept apart from `PdfStructureUpdate`, which carries the one fact a document
/// cannot know — whether a page came from another file.
struct DocumentLayout {
    num_pages: i32,
    pages: Vec<PdfPageInfo>,
    outline: Vec<PdfOutlineItem>,
    /// Noted on the same pass, while every page is loaded anyway.
    linked: LinkedAnnotations,
}

/// One page's geometry as the frontend receives it: the displayed size, the
/// page's own `/Rotate` already applied, and that rotation.
fn measure_page(page: &PdfPage<'_>) -> PdfPageInfo {
    PdfPageInfo {
        width: page.width().value,
        height: page.height().value,
        rotation: page_rotation_degrees(page),
        signed: false,
        section: None,
    }
}

/// Measured out of PDFium page by page; what an open reports. Later structure
/// commands answer from `page_infos` instead, the same list off a memo.
fn document_layout(document: &PdfDocument<'static>) -> DocumentLayout {
    let pages = document.pages();
    let mut linked = LinkedAnnotations::default();
    let measured = pages
        .iter()
        .map(|page| {
            linked = linked.with(LinkedAnnotations::of(&page));
            measure_page(&page)
        })
        .collect();

    DocumentLayout {
        num_pages: pages.len(),
        pages: measured,
        outline: collect_bookmark_siblings(document.bookmarks().root()),
        linked,
    }
}

/// What an unloadable page reports as: a gap would renumber every page after
/// it. Not memoised, so a page measurable later still will be.
const UNMEASURED_PAGE: PdfPageInfo = PdfPageInfo {
    width: 595.0,
    height: 842.0,
    rotation: 0.0,
    signed: false,
    section: None,
};

/// Measures only pages not measured before, so a reorder or delete touches
/// PDFium not at all here. One entry per page, always, keeping the count stable.
fn page_infos(entry: &mut OpenDocument) -> Vec<PdfPageInfo> {
    let unmeasured = entry
        .page_ids
        .iter()
        .enumerate()
        .filter(|(_, page_id)| !entry.page_geometry.contains_key(page_id))
        .map(|(index, page_id)| (index as PdfPageIndex, *page_id))
        .collect::<Vec<_>>();
    let measured = {
        let pages = entry.document.pages();

        unmeasured
            .into_iter()
            .filter_map(|(index, page_id)| {
                let page = pages.get(index).ok()?;

                Some((page_id, measure_page(&page)))
            })
            .collect::<Vec<_>>()
    };

    entry.page_geometry.extend(measured);
    entry
        .page_ids
        .iter()
        .map(|page_id| PdfPageInfo {
            signed: entry.signed_page_ids.contains(page_id),
            section: entry
                .sections
                .as_ref()
                .and_then(|book| book.section_of(*page_id)),
            ..entry
                .page_geometry
                .get(page_id)
                .copied()
                .unwrap_or(UNMEASURED_PAGE)
        })
        .collect()
}

/// The layout a structure command reports, plus whether another file's pages
/// remain — read from the same set `save` refuses on, so the key cannot lie.
fn structure_update(entry: &mut OpenDocument) -> PdfStructureUpdate {
    let pages = page_infos(entry);
    // Walked once: the own bookmarks are also what a split of them cuts at.
    let outline = entry.effective_own_outline();
    let splits_by_bookmarks = archive_export::splits_at_bookmarks(
        entry.files_split_outline().as_deref().unwrap_or(&outline),
        pages.len() as i32,
    );

    PdfStructureUpdate {
        splits_by_bookmarks,
        has_merged_pages: !entry.merged_page_ids.is_empty(),
        has_foreign_pages: entry.combined(),
        padding: entry.padding_sheets(),
        // Down to one file, still said: its own bookmarks are what a Save As
        // writes once none of the document's own pages are left.
        sections: entry
            .sections
            .as_ref()
            .map(|book| book.infos(&entry.page_ids))
            .unwrap_or_default(),
        file_options: entry
            .sections
            .as_ref()
            .filter(|book| book.several(&entry.page_ids))
            .map(|book| book.options),
        num_pages: pages.len() as i32,
        outline,
        pages,
        signatures: entry.signatures(),
    }
}

fn collect_bookmark_siblings(mut bookmark: Option<PdfBookmark<'_>>) -> Vec<PdfOutlineItem> {
    let mut items = Vec::new();

    while let Some(current) = bookmark {
        let page_number = current
            .destination()
            .and_then(|destination| destination.page_index().ok())
            .map(|page_index| page_index + 1);
        let children = collect_bookmark_siblings(current.first_child());

        items.push(PdfOutlineItem {
            title: current.title().unwrap_or_default(),
            page_number,
            items: children,
        });
        bookmark = current.next_sibling();
    }

    items
}

mod a4_export;
mod archive_export;
mod bookmarks;
mod compress;
mod dedup;
mod file_identity;
mod file_sources;
mod image_dpi;
mod image_import;
mod io;
mod marks;
mod owned_content;
mod page_import;
mod page_ops;
mod page_reorder;
mod page_undo;
mod print;
mod raster;
mod sections;
mod signature_flatten;
mod signatures;
mod snapshot;
mod text_runs;
mod watermark_preview;

pub use a4_export::A4Copy;
pub use file_identity::{same_file, FileKey};
pub use file_sources::{FileSourceInfo, SOURCE_CHANGED};
pub use image_import::is_merge_image;
use image_import::{image_page_document, read_image, PreparedImage};
use io::{fingerprint, read_pdf_bytes, read_pdf_file, Fingerprint};
use owned_content::OwnedContentState;
pub use owned_content::PageNumbersOutcome;
use page_ops::{page_index, PageStash};
pub use print::{
    PrintBitmap, PrintJob, PrintPageSize, PrintPixelOrder, MAX_PRINT_RENDER_DIMENSION,
};
use raster::RawBitmap;
pub use sections::{FileOptions, PdfPaddingSheet, PdfSection};
use signatures::OpenedFile;
use snapshot::DocumentSnapshot;

#[cfg(test)]
mod tests;
