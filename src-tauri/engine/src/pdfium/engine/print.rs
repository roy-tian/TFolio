//! Immutable print snapshots of an open document: once taken, edits to or
//! closing of the tab cannot disturb an open print dialog or spooling job, and
//! any odd-page blank sheets Save As would add are already materialized with
//! their planned page numbers.

use std::sync::atomic::{AtomicBool, Ordering};

use super::*;

/// Caps a single print bitmap so an oversized poster page cannot ask for a
/// raster buffer no desktop can hold (4960 px covers A3 at 300 dpi and A4 past
/// 400 dpi).
pub const MAX_PRINT_RENDER_DIMENSION: i32 = 4960;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PrintPageSize {
    pub width_points: f32,
    pub height_points: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrintPixelOrder {
    /// `[B, G, R, A]` — Cairo's little-endian `Rgb24`/`ARgb32` byte layout.
    Bgra,
    /// `[R, G, B, A]` — CoreGraphics `NoneSkipLast` byte layout.
    Rgba,
}

/// Tightly packed 32-bit opaque pixels (`width * height * 4` bytes) rendered
/// onto white for a single printed page.
pub struct PrintBitmap {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Owns a snapshot PDF inside [`PdfiumEngine`] until the print dialog and spool
/// finish. Safe to share across threads (`Arc<PrintJob>`); callers should call
/// [`PrintJob::close`] off the UI thread once done so dropping is a no-op.
pub struct PrintJob {
    engine: Arc<PdfiumEngine>,
    id: u64,
    pages: Vec<PrintPageSize>,
    closed: AtomicBool,
}

impl PrintJob {
    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    pub fn page_size(&self, page_index: usize) -> Option<PrintPageSize> {
        self.pages.get(page_index).copied()
    }

    pub fn pages(&self) -> &[PrintPageSize] {
        &self.pages
    }

    /// Renders `page_index` (0-based) onto an opaque white 32-bit bitmap of
    /// `(width, height)` pixels, rotated 90 degrees clockwise when
    /// `rotate_90_cw` is true. Holds the engine's PDFium lock for this page
    /// alone.
    pub fn render_page(
        &self,
        page_index: usize,
        width: i32,
        height: i32,
        rotate_90_cw: bool,
        pixel_order: PrintPixelOrder,
    ) -> Result<PrintBitmap, String> {
        if !(1..=MAX_PRINT_RENDER_DIMENSION).contains(&width)
            || !(1..=MAX_PRINT_RENDER_DIMENSION).contains(&height)
        {
            return Err(format!(
                "print render size {width}x{height} is outside 1..={MAX_PRINT_RENDER_DIMENSION}"
            ));
        }

        if self.closed.load(Ordering::Acquire) {
            return Err("print job has already closed".into());
        }

        self.engine.render_print_job_page(
            self.id,
            page_index,
            width,
            height,
            rotate_90_cw,
            pixel_order,
        )
    }

    /// Whether `page_index` (0-based) carries form widget annotations that
    /// PDFium's vector `FPDF_RenderPage` omits (requiring `FPDF_FFLDraw` on
    /// the raster path instead).
    pub fn page_has_widgets(&self, page_index: usize) -> Result<bool, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("print job has already closed".into());
        }

        self.engine.print_job_page_has_widgets(self.id, page_index)
    }

    /// Draws `page_index` (0-based) directly into a Windows printer `HDC` via
    /// PDFium's vector GDI driver (`FPDF_RenderPage`).
    ///
    /// # Safety
    /// `hdc` must be a valid Windows printer `HDC` inside an active
    /// `StartPage`..`EndPage` pair for the duration of this call.
    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    pub unsafe fn render_page_to_hdc(
        &self,
        page_index: usize,
        hdc: isize,
        start_x: i32,
        start_y: i32,
        size_x: i32,
        size_y: i32,
        rotate_90_cw: bool,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("print job has already closed".into());
        }

        // SAFETY: forwarded from caller's contract on `hdc`.
        unsafe {
            self.engine.render_print_job_page_to_hdc(
                self.id,
                page_index,
                hdc,
                start_x,
                start_y,
                size_x,
                size_y,
                rotate_90_cw,
            )
        }
    }

    /// Releases the snapshot PDF inside the engine; idempotent.
    pub fn close(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.engine.close_print_job(self.id);
        }
    }
}

impl Drop for PrintJob {
    fn drop(&mut self) {
        self.close();
    }
}

fn tight_four_channel_pixels(
    raw: &[u8],
    width: u32,
    height: u32,
    format: PdfBitmapFormat,
) -> Result<Vec<u8>, String> {
    let (w, h) = (width as usize, height as usize);
    let channels = match format {
        PdfBitmapFormat::Gray => 1,
        PdfBitmapFormat::BGR => 3,
        PdfBitmapFormat::BGRx | PdfBitmapFormat::BGRA => 4,
    };
    let stride = raw.len().checked_div(h).unwrap_or(0);

    if w == 0 || h == 0 || stride < w * channels {
        return Err("PDFium's print bitmap is empty or smaller than its size".into());
    }

    let row_bytes = w * 4;
    if channels == 4 && stride == row_bytes {
        return Ok(raw.to_vec());
    }

    let mut out = vec![0xFF; row_bytes * h];
    let rows = out
        .chunks_exact_mut(row_bytes)
        .zip(raw.chunks_exact(stride));

    match channels {
        1 => rows.for_each(|(dst, src)| {
            for (pixel, &gray) in dst.as_chunks_mut::<4>().0.iter_mut().zip(&src[..w]) {
                pixel[0] = gray;
                pixel[1] = gray;
                pixel[2] = gray;
                pixel[3] = 0xFF;
            }
        }),
        3 => rows.for_each(|(dst, src)| {
            for (pixel, triple) in dst
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(src[..w * 3].as_chunks::<3>().0)
            {
                pixel[0] = triple[0];
                pixel[1] = triple[1];
                pixel[2] = triple[2];
                pixel[3] = 0xFF;
            }
        }),
        _ => rows.for_each(|(dst, src)| dst.copy_from_slice(&src[..row_bytes])),
    }

    Ok(out)
}

impl PdfiumEngine {
    /// Takes an immutable print snapshot of `document_id`, materializing any
    /// odd-page blank sheets (with their planned page numbers) so the OS print
    /// dialog's page count and page ranges match Save As and the viewer.
    pub fn create_print_job(self: &Arc<Self>, document_id: u64) -> Result<PrintJob, String> {
        let (id, pages) = self.open_print_job(document_id)?;

        Ok(PrintJob {
            engine: Arc::clone(self),
            id,
            pages,
            closed: AtomicBool::new(false),
        })
    }

    pub(super) fn open_print_job(
        &self,
        document_id: u64,
    ) -> Result<(u64, Vec<PrintPageSize>), String> {
        let documents = self.lock_documents()?;
        let entry = open_entry(&documents, document_id)?;
        let padding = entry.padding_indices();

        let snapshot = if padding.is_empty() {
            match &entry.clean_snapshot {
                // Zero-copy reuse when the document still matches its opened bytes.
                Some(DocumentSnapshot::Shared(bytes)) => {
                    DocumentSnapshot::Shared(Arc::clone(bytes))
                }
                _ => DocumentSnapshot::new(entry.document.save_to_bytes().map_err(|error| {
                    format!("PDFium could not prepare the document for printing: {error}")
                })?),
            }
        } else {
            let bytes = entry.document.save_to_bytes().map_err(|error| {
                format!("PDFium could not prepare the document for printing: {error}")
            })?;
            DocumentSnapshot::new(self.padded(bytes, entry, &padding)?)
        };

        let mut pages = Vec::with_capacity(entry.page_ids.len() + padding.len());
        let mut padding_iter = padding.iter().copied().peekable();

        for (index, page_id) in entry.page_ids.iter().enumerate() {
            let shown = entry
                .page_geometry
                .get(page_id)
                .copied()
                .unwrap_or(UNMEASURED_PAGE);
            let size = PrintPageSize {
                width_points: shown.width,
                height_points: shown.height,
            };
            pages.push(size);

            if padding_iter.peek() == Some(&index) {
                padding_iter.next();
                pages.push(size);
            }
        }

        let (document, _clean) = snapshot
            .load(self.pdfium)
            .map_err(|error| format!("PDFium could not load the print snapshot: {error}"))?;

        if document.pages().len() as usize != pages.len() {
            pages = document
                .pages()
                .iter()
                .map(|page| PrintPageSize {
                    width_points: page.width().value,
                    height_points: page.height().value,
                })
                .collect();
        }

        if pages.is_empty() {
            return Err("the document has no pages to print".into());
        }

        let id = self.next_print_job_id.fetch_add(1, Ordering::Relaxed);
        self.print_jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id, document);

        Ok((id, pages))
    }

    pub(super) fn render_print_job_page(
        &self,
        job_id: u64,
        page_index: usize,
        width: i32,
        height: i32,
        rotate_90_cw: bool,
        pixel_order: PrintPixelOrder,
    ) -> Result<PrintBitmap, String> {
        let (bytes, actual_width, actual_height, format) = {
            let _documents = self.lock_documents()?;
            let jobs = self
                .print_jobs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let document = jobs
                .get(&job_id)
                .ok_or_else(|| "print job is no longer open".to_string())?;
            let index = PdfPageIndex::try_from(page_index)
                .map_err(|_| format!("print page {page_index} is out of range"))?;
            let page = document.pages().get(index).map_err(|error| {
                format!("PDFium could not load print page {page_index}: {error}")
            })?;

            // Keep `use_print_quality(false)` so annotations saved by earlier
            // TFolio versions without `/F 4` still print WYSIWYG with the viewer;
            // newly created marks also set the PDF Print flag in `marks.rs`.
            let mut config = PdfRenderConfig::new()
                .set_fixed_size(width, height)
                .set_clear_color(PdfColor::WHITE)
                .render_annotations(true)
                .render_form_data(true)
                .set_reverse_byte_order(matches!(pixel_order, PrintPixelOrder::Rgba));

            if rotate_90_cw {
                config = config.rotate(PdfPageRenderRotation::Degrees90, false);
            }

            let bitmap = page
                .render_with_config(&config)
                .map_err(|error| format!("PDFium could not render print page: {error}"))?;
            let format = bitmap
                .format()
                .map_err(|error| format!("PDFium reported no pixel format: {error}"))?;

            (
                bitmap.as_raw_bytes(),
                bitmap.width() as u32,
                bitmap.height() as u32,
                format,
            )
        };

        let bytes = tight_four_channel_pixels(&bytes, actual_width, actual_height, format)?;

        Ok(PrintBitmap {
            bytes,
            width: actual_width,
            height: actual_height,
        })
    }

    pub(super) fn print_job_page_has_widgets(
        &self,
        job_id: u64,
        page_index: usize,
    ) -> Result<bool, String> {
        let _documents = self.lock_documents()?;
        let jobs = self
            .print_jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let document = jobs
            .get(&job_id)
            .ok_or_else(|| "print job is no longer open".to_string())?;
        let index = PdfPageIndex::try_from(page_index)
            .map_err(|_| format!("print page {page_index} is out of range"))?;
        let page = document
            .pages()
            .get(index)
            .map_err(|error| format!("PDFium could not load print page {page_index}: {error}"))?;

        Ok(page.annotations().iter().any(|annotation| {
            matches!(
                annotation.annotation_type(),
                PdfPageAnnotationType::Widget | PdfPageAnnotationType::XfaWidget
            )
        }))
    }

    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    unsafe fn render_print_job_page_to_hdc(
        &self,
        job_id: u64,
        page_index: usize,
        hdc: isize,
        start_x: i32,
        start_y: i32,
        size_x: i32,
        size_y: i32,
        rotate_90_cw: bool,
    ) -> Result<(), String> {
        // `FPDF_ANNOT` renders visible annotations WYSIWYG (including marks from
        // older TFolio files without `/F 4`); omit `FPDF_PRINTING` for the same
        // reason as the raster path.
        const FPDF_ANNOT: std::os::raw::c_int = 1;

        let _documents = self.lock_documents()?;
        let jobs = self
            .print_jobs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let document = jobs
            .get(&job_id)
            .ok_or_else(|| "print job is no longer open".to_string())?;
        let index = PdfPageIndex::try_from(page_index)
            .map_err(|_| format!("print page {page_index} is out of range"))?;
        let page = document
            .pages()
            .get(index)
            .map_err(|error| format!("PDFium could not load print page {page_index}: {error}"))?;
        let bindings = document.bindings();
        let page_handle = bindings.get_handle_from_page(&page);
        let dc = windows::Win32::Graphics::Gdi::HDC(hdc as *mut std::ffi::c_void);
        let rotate = if rotate_90_cw { 1 } else { 0 };

        // SAFETY: `dc` is guaranteed valid by the caller, `page_handle` lives
        // for the borrow of `page`, and `_documents` serializes PDFium calls.
        unsafe {
            bindings.FPDF_RenderPage(
                dc,
                page_handle,
                start_x,
                start_y,
                size_x,
                size_y,
                rotate,
                FPDF_ANNOT,
            );
        }

        Ok(())
    }

    pub(super) fn close_print_job(&self, job_id: u64) {
        if let Ok(_documents) = self.lock_documents() {
            self.print_jobs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&job_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tight_four_channel_pixels_strips_row_padding() {
        let raw = vec![
            1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, //
            7, 8, 9, 255, 10, 11, 12, 255, 0, 0, 0, 0,
        ];
        let packed = tight_four_channel_pixels(&raw, 2, 2, PdfBitmapFormat::BGRA).unwrap();

        assert_eq!(
            packed,
            vec![1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]
        );
    }

    #[test]
    fn tight_four_channel_pixels_expands_gray_and_bgr() {
        let gray =
            tight_four_channel_pixels(&[10, 20, 30, 40], 2, 2, PdfBitmapFormat::Gray).unwrap();
        assert_eq!(
            gray,
            vec![
                10, 10, 10, 255, 20, 20, 20, 255, //
                30, 30, 30, 255, 40, 40, 40, 255,
            ]
        );

        // One pixel per row, padded to a 4-byte boundary.
        let bgr = tight_four_channel_pixels(&[1, 2, 3, 0, 4, 5, 6, 0], 1, 2, PdfBitmapFormat::BGR)
            .unwrap();
        assert_eq!(bgr, vec![1, 2, 3, 255, 4, 5, 6, 255]);
    }
}
