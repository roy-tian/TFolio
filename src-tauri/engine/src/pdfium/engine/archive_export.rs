use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

use super::io::MergeDraft;
use super::*;
use crate::pdfium::archive::{ArchiveOptions, ImageFormat};
use crate::pdfium::archive_links::{collect_links, write_navigation};

struct Section {
    title: String,
    start: i32,
    end: i32,
}

/// Whether a split by bookmarks has anywhere to cut: a top-level bookmark
/// with one of the `pages` for its destination.
pub(super) fn splits_at_bookmarks(outline: &[PdfOutlineItem], pages: i32) -> bool {
    outline.iter().any(|item| {
        item.page_number
            .is_some_and(|page| (1..=pages).contains(&page))
    })
}

impl OpenDocument {
    /// The top-level bookmarks a split by bookmarks cuts at. Files added to the
    /// document split as a Save As would bookmark them, a part per file where
    /// it writes a bookmark per file.
    pub(super) fn split_outline(&self) -> Vec<PdfOutlineItem> {
        self.files_split_outline()
            .unwrap_or_else(|| self.effective_own_outline())
    }

    /// `split_outline` while files added to the document still show; `None`
    /// where the split cuts at the document's own bookmarks.
    pub(super) fn files_split_outline(&self) -> Option<Vec<PdfOutlineItem>> {
        self.sections
            .as_ref()
            .filter(|_| self.combined())
            .map(|book| outline_items(&book.outline(&self.page_ids, &[])))
    }
}

fn sections(outline: &[PdfOutlineItem], pages: i32) -> Result<Vec<Section>, String> {
    let mut starts: Vec<_> = outline
        .iter()
        .filter_map(|item| {
            item.page_number
                .filter(|page| (1..=pages).contains(page))
                .map(|page| (page - 1, item.title.clone()))
        })
        .collect();
    starts.sort_by_key(|(page, _)| *page);
    starts.dedup_by_key(|(page, _)| *page);
    if starts.is_empty() {
        return Err("this document has no top-level bookmarks with page destinations".into());
    }
    if starts[0].0 > 0 {
        starts.insert(0, (0, String::new()));
    }
    Ok(starts
        .iter()
        .enumerate()
        .map(|(index, (start, title))| Section {
            title: title.clone(),
            start: *start,
            end: starts.get(index + 1).map_or(pages, |(page, _)| *page),
        })
        .collect())
}

fn outline_items(nodes: &[OutlineNode]) -> Vec<PdfOutlineItem> {
    nodes
        .iter()
        .map(|node| PdfOutlineItem {
            title: node.title.clone(),
            page_number: i32::try_from(node.page + 1).ok(),
            items: outline_items(&node.children),
        })
        .collect()
}

fn section_name(index: usize, title: &str) -> String {
    // A part named for a file would otherwise end in `.pdf.pdf`.
    let title = match title.len().checked_sub(4) {
        Some(stem)
            if title.is_char_boundary(stem) && title[stem..].eq_ignore_ascii_case(".pdf") =>
        {
            &title[..stem]
        }
        _ => title,
    };
    let title: String = title
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"/\\|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let title = io::bounded_file_name(title.trim().trim_matches('.'));
    if title.is_empty() {
        format!("{:03}.pdf", index + 1)
    } else {
        format!("{:03}-{title}.pdf", index + 1)
    }
}

pub(super) fn section_outline(items: &[PdfOutlineItem], start: i32, end: i32) -> Vec<OutlineNode> {
    items
        .iter()
        .flat_map(|item| {
            let children = section_outline(&item.items, start, end);
            match item.page_number {
                Some(page) if page > start && page <= end => vec![OutlineNode {
                    title: item.title.clone(),
                    page: (page - 1 - start) as usize,
                    children,
                }],
                _ => children,
            }
        })
        .collect()
}

// The bounds the engine enforces on its own: the dialog offers a few named
// densities, but a command's arguments are anyone's to send.
const MIN_IMAGE_DPI: u32 = 72;
const MAX_IMAGE_DPI: u32 = 600;

/// The viewer's render cap keeps a page under a bitmap any screen needs; an
/// export the reader explicitly aimed at print may grow to this, still bounded
/// so a poster page at 600 dpi cannot ask for pixels no desktop can hold.
const MAX_EXPORT_RENDER_WIDTH: i32 = 8192;
const MAX_EXPORT_RENDER_HEIGHT: i32 = 8192;

fn image_dpi(dpi: u32) -> Result<u32, String> {
    if (MIN_IMAGE_DPI..=MAX_IMAGE_DPI).contains(&dpi) {
        Ok(dpi)
    } else {
        Err(format!(
            "an image export needs between {MIN_IMAGE_DPI} and {MAX_IMAGE_DPI} dpi, not {dpi}"
        ))
    }
}

/// The zero-based page indices the reader's selection names, sorted and free of
/// repeats whatever order the sender listed them in.
fn selected_pages(pages: &[u32], total: i32) -> Result<Vec<usize>, String> {
    if pages.is_empty() {
        return Err("an image export needs at least one page".into());
    }
    let mut named: Vec<u32> = pages.to_vec();
    named.sort_unstable();
    named.dedup();
    if named[0] < 1 || named[named.len() - 1] > total as u32 {
        return Err(format!(
            "a page between 1 and {total} must be named, not {} to {}",
            named[0],
            named[named.len() - 1]
        ));
    }
    Ok(named.into_iter().map(|page| (page - 1) as usize).collect())
}

impl PdfiumEngine {
    /// One page's or one section's PDFium work for an archive, under the lock
    /// for that alone: encoding, the ZIP and its fsync happen without it, so
    /// renders elsewhere never wait on a disk. The session's queue keeps this
    /// document's own edits out; an edit that still lands is a refusal, never
    /// a mix of two states in one archive.
    fn with_archive_source<T>(
        &self,
        document_id: u64,
        version: u64,
        whole: Option<&mut MergeDraft<'_>>,
        work: impl FnOnce(&PdfDocument<'static>) -> Result<T, String>,
    ) -> Result<T, String> {
        let documents = self.lock_documents()?;
        let entry = open_entry(&documents, document_id)?;

        if entry.content_version != version {
            return Err(io::EXPORT_DOCUMENT_CHANGED_ERROR.into());
        }

        work(match whole {
            Some(whole) => whole.document(),
            None => &entry.document,
        })
    }

    pub fn export_archive(
        &self,
        document_id: u64,
        path: &Path,
        options: ArchiveOptions,
        mut on_progress: impl FnMut(usize, usize),
    ) -> Result<bool, String> {
        let operation = self.begin_operation(OperationTarget::Archive(document_id));
        let (version, total, outline, padding, flatten, dead_links, mut whole) = {
            let documents = self.lock_documents()?;
            let entry = open_entry(&documents, document_id)?;
            // A ZIP can never replace an open PDF, including one reached through an alias.
            if io::is_open_document_file(&documents, path, None) {
                return Err("an archive cannot replace an open PDF".into());
            }
            if self.is_signed_file(&documents, path) {
                return Err(signatures::EXPORT_SIGNED_ERROR.into());
            }
            // Images are pixels, which no signature is part of; a split PDF
            // carries its pages' signature widgets as any page copy does.
            let flatten = match options {
                ArchiveOptions::Images { .. } => false,
                _ => entry.output_flattens()?,
            };
            let outline = entry.split_outline();
            let total = entry.document.pages().len() as usize;
            // The last thing here that can fail: once made, the copy closes by
            // taking the lock this block holds.
            let whole = if flatten {
                let pages: Vec<usize> = (0..total).collect();

                signatures::whole_flattened(self.pdfium, &entry.document, &pages, entry.linked)?
                    .map(|document| MergeDraft::holding(self, document))
            } else {
                None
            };

            (
                entry.content_version,
                total,
                outline,
                entry.padding_indices(),
                flatten,
                entry.linked.dead_links(Headed::Away),
                whole,
            )
        };
        // Drawn in already where the document had to be flattened whole.
        let flatten = flatten && whole.is_none();
        // A virtual blank has no file of its own. Keep the gap in the names
        // so a page still has the number shown under its thumbnail.
        let sheet_number = |page: usize| page + 1 + padding.partition_point(|&after| after < page);
        let dpi = if let ArchiveOptions::Images { dpi, .. } = options {
            image_dpi(dpi)?
        } else {
            POINTS_PER_INCH as u32
        };
        let selected = if let ArchiveOptions::Images { pages, .. } = &options {
            Some(selected_pages(pages, total as i32)?)
        } else {
            None
        };
        let parts = if options == ArchiveOptions::Bookmarks {
            sections(&outline, total as i32)?
        } else {
            Vec::new()
        };
        // Progress counts what the archive will hold: every page for the two
        // document splits, the reader's own selection for images.
        let progress_total = selected.as_ref().map_or(total, Vec::len);
        on_progress(0, progress_total);
        let mut staged = io::StagedFile::beside(path)?;
        let mut zip = ZipWriter::new(staged.file());
        // Images and PDF streams are already compressed; store them without another buffer.
        let entry_options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .large_file(true);
        let failed = |error| format!("could not write ZIP archive: {error}");
        match options {
            ArchiveOptions::Bookmarks => {
                for (index, section) in parts.iter().enumerate() {
                    if operation.is_cancelled() {
                        return Ok(false);
                    }
                    let copied =
                        self.with_archive_source(document_id, version, whole.as_mut(), |source| {
                            let mut part = self.pdfium.create_new_pdf().map_err(|error| {
                                format!("could not create a split PDF: {error}")
                            })?;
                            let mut links = Vec::new();
                            for page in section.start..section.end {
                                if operation.is_cancelled() {
                                    return Ok(None);
                                }
                                let source_page = source.pages().get(page).map_err(|error| {
                                    format!("could not read page links: {error}")
                                })?;
                                links.push(collect_links(&source_page)?);
                                part.pages_mut()
                                    .copy_page_from_document(source, page, page - section.start)
                                    .map_err(|error| {
                                        let number = sheet_number(page as usize);
                                        format!("could not copy page {number}: {error}")
                                    })?;
                                on_progress((page + 1) as usize, total);
                            }
                            let bytes = part
                                .save_to_bytes()
                                .map_err(|error| format!("could not save a split PDF: {error}"))?;
                            Ok(Some((bytes, links)))
                        })?;
                    let Some((bytes, links)) = copied else {
                        return Ok(false);
                    };
                    let Some(mut bytes) = write_navigation(
                        bytes,
                        &section_outline(&outline, section.start, section.end),
                        &links,
                        section.start,
                        dead_links,
                        || operation.is_cancelled(),
                    )?
                    else {
                        return Ok(false);
                    };
                    // After the links: they are found again by their index in
                    // `/Annots`, which taking the signature widgets out shifts.
                    if flatten {
                        bytes = signatures::flattened_bytes(bytes)?;
                    }
                    zip.start_file(section_name(index, &section.title), entry_options)
                        .map_err(failed)?;
                    zip.write_all(&bytes)
                        .map_err(|error| format!("could not write split PDF: {error}"))?;
                }
            }
            ArchiveOptions::Pages => {
                for page in 0..total as i32 {
                    if operation.is_cancelled() {
                        return Ok(false);
                    }
                    let number = sheet_number(page as usize);
                    let mut bytes =
                        self.with_archive_source(document_id, version, whole.as_mut(), |source| {
                            let mut part = self.pdfium.create_new_pdf().map_err(|error| {
                                format!("could not create a split PDF: {error}")
                            })?;
                            part.pages_mut()
                                .copy_page_from_document(source, page, 0)
                                .map_err(|error| {
                                    format!("could not copy page {number}: {error}")
                                })?;
                            part.save_to_bytes()
                                .map_err(|error| format!("could not save a split PDF: {error}"))
                        })?;
                    // Byte work, so off the lock `with_archive_source` holds.
                    if dead_links {
                        bytes = without_unrewritten_links(bytes, Headed::Away)?;
                    }
                    if flatten {
                        bytes = signatures::flattened_bytes(bytes)?;
                    }
                    // No navigation to restore: a single page carries no
                    // outline of its own, and every link off it is dropped.
                    zip.start_file(format!("{number:04}.pdf"), entry_options)
                        .map_err(failed)?;
                    zip.write_all(&bytes)
                        .map_err(|error| format!("could not write split PDF: {error}"))?;
                    on_progress(page as usize + 1, total);
                }
            }
            ArchiveOptions::Images { image_format, .. } => {
                for (done, &page) in selected.as_deref().unwrap_or_default().iter().enumerate() {
                    if operation.is_cancelled() {
                        return Ok(false);
                    }
                    let number = sheet_number(page);
                    let raw = self.with_archive_source(document_id, version, None, |source| {
                        let page_handle = source
                            .pages()
                            .get(page as i32)
                            .map_err(|error| format!("could not load page {number}: {error}"))?;
                        let config = PdfRenderConfig::new()
                            .scale_page_by_factor(dpi as f32 / POINTS_PER_INCH)
                            .set_maximum_width(MAX_EXPORT_RENDER_WIDTH)
                            .set_maximum_height(MAX_EXPORT_RENDER_HEIGHT)
                            .render_annotations(true)
                            .render_form_data(true)
                            // What `RawBitmap::into_rgb` reads.
                            .set_reverse_byte_order(true);
                        let bitmap = page_handle
                            .render_with_config(&config)
                            .map_err(|error| format!("could not render page {number}: {error}"))?;
                        RawBitmap::copy_of(&bitmap)
                    })?;
                    let pixels = raw.into_rgb()?;
                    let extension = if image_format == ImageFormat::Jpg {
                        "jpg"
                    } else {
                        "png"
                    };
                    let encoded = if image_format == ImageFormat::Jpg {
                        let mut jpeg = Vec::new();
                        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 95)
                            .encode_image(&pixels)
                            .map(|()| jpeg)
                            .map_err(|error| error.to_string())
                    } else {
                        // Adaptive, not the page transfer's fast filter: this is a
                        // file the reader keeps, encoded off the lock anyway.
                        let mut png = Vec::new();
                        image::ImageEncoder::write_image(
                            image::codecs::png::PngEncoder::new(&mut png),
                            &pixels,
                            pixels.width(),
                            pixels.height(),
                            image::ExtendedColorType::Rgb8,
                        )
                        .map(|()| png)
                        .map_err(|error| error.to_string())
                    }
                    .map_err(|error| format!("could not encode page {number}: {error}"))?;
                    zip.start_file(format!("{number:04}.{extension}"), entry_options)
                        .map_err(failed)?;
                    zip.write_all(&encoded)
                        .map_err(|error| format!("could not write page {number}: {error}"))?;
                    on_progress(done + 1, progress_total);
                }
            }
        }
        // Closed once every part is copied, not after the archive is flushed.
        drop(whole);
        if operation.is_cancelled() {
            return Ok(false);
        }
        zip.finish().map_err(failed)?;
        // Flushed before the lock, so the commit's own flush under it finds
        // nothing left: no render should wait on the disk taking an archive.
        staged
            .file()
            .sync_all()
            .map_err(|error| format!("could not flush the archive: {error}"))?;

        // The lock was let go between pages, so another window may have opened
        // or bound this very path since the check above: checked again under
        // the lock the archive lands under, as a compressed copy is.
        let documents = self.lock_documents()?;
        if io::is_open_document_file(&documents, path, None) {
            return Err("an archive cannot replace an open PDF".into());
        }
        if self.is_signed_file(&documents, path) {
            return Err(signatures::EXPORT_SIGNED_ERROR.into());
        }
        if operation.is_cancelled() {
            return Ok(false);
        }
        staged.commit()?;

        Ok(true)
    }
}
