mod archive;
mod archive_links;
mod compress;
mod engine;
mod font;
mod geometry;
mod import_links;
mod library;
mod outline;
mod page_numbers;
mod watermark;

use serde::{Deserialize, Serialize};

pub use archive::{ArchiveOptions, ImageFormat};
pub use compress::{CompressionEstimate, CompressionOptions};
pub use engine::{
    is_merge_image, A4Copy, EnginePaths, FileKey, FileOptions, FileSourceInfo, OperationTarget,
    PageNumbersOutcome, PdfPaddingSheet, PdfSection, PdfiumEngine, PrintBitmap, PrintJob,
    PrintPageSize, PrintPixelOrder, MAX_PRINT_RENDER_DIMENSION, MERGE_IMAGE_EXTENSIONS,
    SOURCE_CHANGED,
};
pub use font::{download_fallback_font, CJK_FONT_NAME};
pub use library::PDFIUM_LIBRARY_NAME;
pub use page_numbers::{PageNumbersConfig, PageNumbersPreferences};
pub use watermark::WatermarkConfig;

// The one ceiling every PDF this app reads is held to, wherever it came from
// — also the ceiling a conversion's output must meet before it is one.
pub const MAX_PDF_BYTES: usize = 512 * 1024 * 1024;

/// The frontend matches this refusal by its "MiB limit" substring
/// (`loadPdfFromPath` in `App.tsx`), so every call site shares one wording.
pub fn size_limit_error() -> String {
    format!(
        "PDF file exceeds the {} MiB limit",
        MAX_PDF_BYTES / 1024 / 1024
    )
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfDocumentInfo {
    id: u64,
    num_pages: i32,
    pages: Vec<PdfPageInfo>,
    outline: Vec<PdfOutlineItem>,
    /// As in [`PdfStructureUpdate`].
    splits_by_bookmarks: bool,
    /// The file this document was opened from. `None` — opened from bytes —
    /// disables saving; only exporting can give it a file.
    path: Option<String>,
    /// As in [`PdfStructureUpdate`]: a new document of another one's pages can
    /// open already export-only.
    has_merged_pages: bool,
    /// As in [`PdfStructureUpdate`]; a document opens as its file alone.
    has_foreign_pages: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sections: Vec<PdfSection>,
    /// As in [`PdfStructureUpdate`]: only a document made of files has any.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    padding: Vec<PdfPaddingSheet>,
    /// As in [`PdfStructureUpdate`].
    #[serde(skip_serializing_if = "Option::is_none")]
    file_options: Option<FileOptions>,
    signatures: PdfSignatures,
}

impl PdfDocumentInfo {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// A document new in memory, opening as a structure change left it.
    fn from_structure(id: u64, update: PdfStructureUpdate) -> Self {
        Self {
            id,
            num_pages: update.num_pages,
            pages: update.pages,
            outline: update.outline,
            splits_by_bookmarks: update.splits_by_bookmarks,
            path: None,
            has_merged_pages: update.has_merged_pages,
            has_foreign_pages: update.has_foreign_pages,
            sections: update.sections,
            padding: update.padding,
            file_options: update.file_options,
            signatures: update.signatures,
        }
    }
}

/// The digital signatures a file opened with. `intact` is a check of their
/// structure in the file on disk, never of who signed, and holds while the
/// document is bound to that file, which is then never written over.
#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSignatures {
    count: usize,
    intact: bool,
    /// What the reader chose for them before the first change that breaks
    /// them; until then every such change is refused.
    decision: Option<SignatureDecision>,
    /// Drawn into the pages in place, as `Flatten` does before the first edit.
    flattened: bool,
}

/// What becomes of intact signatures once something would break them.
/// `Flatten` keeps their look as page content; `Keep` leaves the fields,
/// which then read as invalid, and an A4 fit drops them.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SignatureDecision {
    Flatten,
    Keep,
}

/// The frontend holds no mirror of the page list to patch, so it replaces its
/// copy wholesale after every structure change.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfStructureUpdate {
    num_pages: i32,
    pages: Vec<PdfPageInfo>,
    outline: Vec<PdfOutlineItem>,
    /// Whether a split by bookmarks has a bookmark to cut at: the document's
    /// own, or once files were added, those a Save As would write.
    splits_by_bookmarks: bool,
    /// Like a watermark, a copy of a page carrying one or page numbers leaves the
    /// document export-only; the frontend's save key reads this, not its history.
    has_merged_pages: bool,
    /// Pages an added file brought in remain, or the pages still show as
    /// several files: a save may not replace the file with them, only a Save
    /// As write them, as `save` itself enforces.
    has_foreign_pages: bool,
    /// The blank pages a Save As will add between files, for the viewer and
    /// print to show where it will put them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    padding: Vec<PdfPaddingSheet>,
    /// The files the pages came from once any were added, still said with one
    /// left: empty for a document that never had any.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sections: Vec<PdfSection>,
    /// How those files are laid out and saved; absent with one file.
    #[serde(skip_serializing_if = "Option::is_none")]
    file_options: Option<FileOptions>,
    signatures: PdfSignatures,
}

/// An image is laid on a sheet of its own; a Word document arrives as the PDF
/// this machine's office suite made of it — the only renderer it can be trusted to.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeSourceKind {
    Pdf,
    Image,
    Word,
}

/// Why a file read for a document could not be read, where "unreadable" would
/// not say. The workspace words these itself; the detail an engine reported
/// stays in the error it came with.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeSourceError {
    ConverterMissing,
    ConversionFailed,
    /// A `.pdf` with no PDF header near its start: most often a file a
    /// document-control agent keeps encrypted.
    NotAPdf,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOutcome {
    path: String,
    /// Whether the document is now bound to `path` — false only for a copy-only
    /// document's copy. This, not the operation's name, marks the history saved.
    saved_to_source: bool,
    /// As they stand after the write: an edited copy moves the document off
    /// the signed file, which the frontend's badge and save key follow.
    signatures: PdfSignatures,
}

impl ExportOutcome {
    pub fn saved_to_source(&self) -> bool {
        self.saved_to_source
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
struct PdfPageInfo {
    // `width`/`height` are displayed dimensions (`/Rotate` already applied),
    // matching the rendered bitmap; `rotation` orients the frontend text layer.
    width: f32,
    height: f32,
    rotation: f32,
    /// Shows a signature field's widget: its thumbnail is marked. Left out
    /// when false, as nearly every page is.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    signed: bool,
    /// The file the page belongs to, once the document has more than one.
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<u64>,
}

/// A text run's bounding box in *unrotated* page points, top-left origin: the
/// frontend rotates the whole text layer by the page's rotation.
#[derive(Serialize)]
pub struct PdfTextSpan {
    text: String,
    left: f32,
    top: f32,
    width: f32,
    height: f32,
}

/// *Unrotated* page points with a top-left origin, so callers never have to
/// know which way PDFium counts its own axes.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePointsRect {
    left: f32,
    top: f32,
    width: f32,
    height: f32,
}

/// One occurrence; a wrapped one has a rectangle per line, kept together so
/// the result counter advances by occurrences rather than lines.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSearchMatch {
    page_number: i32,
    rects: Vec<PagePointsRect>,
}

/// A search can be stopped when its term changes; `cancelled` lets the
/// frontend discard the interrupted run's partial matches.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfSearchOutcome {
    cancelled: bool,
    /// True when the bounded IPC result has more occurrences than it can safely
    /// retain. The returned prefix remains navigable and is labelled as such.
    limit_reached: bool,
    matches: Vec<PdfSearchMatch>,
}

/// A block of `color` with `opacity` on its alpha — no border or radius: the
/// reader picks how much of what is under it still shows through.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectStyle {
    color: String,
    opacity: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectEffect {
    kind: RectEffectKind,
    /// Mosaic block size or blur sigma, in page points.
    strength: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum RectEffectKind {
    Mosaic,
    Blur,
}

/// The same space `PagePointsRect` uses. A note is placed by its top-left
/// corner — where the reader clicked — not the baseline PDFium draws from.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePoint {
    left: f32,
    top: f32,
}

/// No family to pick: Latin text draws in Helvetica, anything else in a face
/// the machine can embed — a control would offer a choice a note might not get.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextNoteStyle {
    /// Point size, as a PDF measures type.
    font_size: f32,
    color: String,
    opacity: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PdfOutlineItem {
    title: String,
    page_number: Option<i32>,
    items: Vec<PdfOutlineItem>,
}
