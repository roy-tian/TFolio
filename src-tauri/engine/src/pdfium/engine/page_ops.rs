use super::owned_content::{OwnedTailState, PageNumberStamp};
use super::page_import::{copied_pages, detached_bytes, detached_pages, lent_copy, ImportRollback};
use super::*;

/// A deleted page's copy and its session state, held so an undo can put both
/// back exactly — self-contained, in a document of its own, released with it.
pub(super) struct PageStash {
    pub(super) document: PdfDocument<'static>,
    /// One record per deleted page, ascending by original position — the order
    /// their copies sit in `document`, and the order a restore reinserts them.
    pub(super) pages: Vec<StashedPage>,
    /// Bookmarks aimed at a deleted page, which a restore points at its copy.
    pub(super) bookmarks: Vec<outline::Relink>,
}

/// The bookmarks whose target is one of `pages` (0-based), by place in the tree.
fn bookmarks_on_pages(
    items: &[PdfOutlineItem],
    pages: &HashSet<usize>,
    path: &mut Vec<usize>,
    found: &mut Vec<outline::Relink>,
) {
    for (index, item) in items.iter().enumerate() {
        path.push(index);

        if let Some(page) = item
            .page_number
            .and_then(|number| usize::try_from(number - 1).ok())
            .filter(|page| pages.contains(page))
        {
            found.push(outline::Relink {
                path: path.clone(),
                page,
            });
        }

        bookmarks_on_pages(&item.items, pages, path, found);
        path.pop();
    }
}

pub(super) struct StashedPage {
    /// The page's 1-based position at the moment it was deleted. LIFO undo
    /// guarantees the document is back in that shape when a restore runs.
    pub(super) position: i32,
    pub(super) page_id: u64,
    /// The page's own mark ids, in the order their annotations sit on it.
    pub(super) marks: Vec<u64>,
    pub(super) revision: u64,
    pub(super) owned: Option<OwnedTailState>,
    pub(super) page_number_stamp: Option<PageNumberStamp>,
    pub(super) padding_number: Option<PaddingPageNumber>,
    /// Whether the page is a copy of owned content, so a restore puts it
    /// back into the set that forbids overwriting the document's file.
    pub(super) merged: bool,
    /// Whether an added file brought the page in, which a restore puts back
    /// into the set that likewise forbids it.
    pub(super) foreign: bool,
}

/// A 1-based page number as a zero-based index, if in range. Checked arithmetic:
/// the number is the WebView's, and must refuse rather than overflow.
pub(super) fn page_index(page_number: i32, page_count: usize) -> Option<usize> {
    page_number
        .checked_sub(1)
        .and_then(|index| usize::try_from(index).ok())
        .filter(|index| *index < page_count)
}

pub(super) fn validate_page_order(
    order: &[i32],
    page_count: usize,
) -> Result<Option<Vec<i32>>, String> {
    if order.len() != page_count {
        return Err("the page order must name every page exactly once".into());
    }

    let mut seen = vec![false; page_count];

    for &page_number in order {
        let Some(index) = page_index(page_number, page_count) else {
            return Err(format!("page {page_number} does not exist"));
        };

        if seen[index] {
            return Err(format!(
                "page {page_number} appears twice in the page order"
            ));
        }

        seen[index] = true;
    }

    if order
        .iter()
        .enumerate()
        .all(|(index, page_number)| *page_number == index as i32 + 1)
    {
        return Ok(None);
    }

    Ok(Some(
        order.iter().map(|page_number| page_number - 1).collect(),
    ))
}

pub(super) fn validate_pages_to_delete(
    page_numbers: &[i32],
    page_count: usize,
) -> Result<Vec<usize>, String> {
    if page_numbers.is_empty() {
        return Err("a deletion needs at least one page".into());
    }

    let mut seen = vec![false; page_count];

    for &page_number in page_numbers {
        let Some(index) = page_index(page_number, page_count) else {
            return Err(format!("page {page_number} does not exist"));
        };

        if seen[index] {
            return Err(format!("page {page_number} appears twice in the deletion"));
        }

        seen[index] = true;
    }

    if page_numbers.len() >= page_count {
        return Err("a document must keep at least one page".into());
    }

    Ok(seen
        .iter()
        .enumerate()
        .filter_map(|(index, selected)| selected.then_some(index))
        .collect())
}

/// Checks the named pages exist and are distinct; hands back ascending indices.
/// Unlike a deletion, these actions may take the whole document at once.
pub(super) fn validate_distinct_pages(
    page_numbers: &[i32],
    page_count: usize,
    action: &str,
) -> Result<Vec<usize>, String> {
    if page_numbers.is_empty() {
        return Err(format!("{action} needs at least one page"));
    }

    let mut seen = vec![false; page_count];

    for &page_number in page_numbers {
        let Some(index) = page_index(page_number, page_count) else {
            return Err(format!("page {page_number} does not exist"));
        };

        if seen[index] {
            return Err(format!("page {page_number} appears twice in {action}"));
        }

        seen[index] = true;
    }

    Ok(seen
        .iter()
        .enumerate()
        .filter_map(|(index, selected)| selected.then_some(index))
        .collect())
}

/// A page's `/Rotate` holds quarter turns and nothing else, so anything else
/// is refused rather than rounded to one: the number is the WebView's.
pub(super) fn quarter_turn(degrees: i32) -> Result<i32, String> {
    let turn = degrees.rem_euclid(360);

    if turn % 90 != 0 {
        return Err(format!("{degrees} is not a quarter turn"));
    }

    Ok(turn)
}

/// The `/Rotate` value for a clockwise turn in degrees, which `quarter_turn`
/// has already established is one of the four.
pub(super) fn quarter_turn_rotation(degrees: i32) -> PdfPageRenderRotation {
    match degrees.rem_euclid(360) {
        90 => PdfPageRenderRotation::Degrees90,
        180 => PdfPageRenderRotation::Degrees180,
        270 => PdfPageRenderRotation::Degrees270,
        _ => PdfPageRenderRotation::None,
    }
}

/// PDFium's page-range syntax for an import, as in "1,3,5-7"; built from
/// ascending indices, so copied pages land in the order the grid shows them.
pub(super) fn page_range_argument(indices: &[usize]) -> String {
    let run = |start: usize, end: usize| {
        if start == end {
            format!("{}", start + 1)
        } else {
            format!("{}-{}", start + 1, end + 1)
        }
    };
    let mut ranges = Vec::new();
    let mut open: Option<(usize, usize)> = None;

    for &index in indices {
        open = match open {
            Some((start, end)) if index == end + 1 => Some((start, index)),
            Some((start, end)) => {
                ranges.push(run(start, end));
                Some((index, index))
            }
            None => Some((index, index)),
        };
    }

    if let Some((start, end)) = open {
        ranges.push(run(start, end));
    }

    ranges.join(",")
}

impl PdfiumEngine {
    /// Rearranges the pages into `order` — the current 1-based page numbers in
    /// their new sequence. The identity order changes nothing and bumps nothing.
    ///
    /// `sections`, for a document of several files, names each position's file
    /// once the pages land: pages pasted among another file's pages join it.
    /// Refused where a file would stand in two places.
    pub fn reorder_pages(
        &self,
        document_id: u64,
        order: &[i32],
        sections: Option<&[u64]>,
    ) -> Result<PdfStructureUpdate, String> {
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        entry.ensure_editable()?;
        entry.check_layout(sections)?;
        let Some(indices) = validate_page_order(order, entry.page_ids.len())? else {
            // Standing still, only the layout can part a file.
            entry.check_files_whole(&[], sections)?;

            // The pages stand still, but a move to the edge of the file beside
            // them still changes which file they belong to.
            if let (Some(book), Some(layout)) = (entry.sections.as_mut(), sections) {
                book.set_layout(&entry.page_ids, layout);
                entry.content_changed();
            }

            return Ok(structure_update(entry));
        };

        entry.check_files_whole(&indices, sections)?;

        // A failed FPDF_MovePages may leave the document in an indeterminate
        // state, so even a pure move takes the M6 snapshot precaution.
        let snapshot = entry.snapshot()?;

        if let Err(error) = super::page_reorder::move_pages(&mut entry.document, &indices) {
            return Err(self.restore_document_snapshot(entry, snapshot, error));
        }

        entry.page_ids = indices
            .iter()
            .map(|index| entry.page_ids[*index as usize])
            .collect();

        if let (Some(book), Some(layout)) = (entry.sections.as_mut(), sections) {
            book.set_layout(&entry.page_ids, layout);
        }

        entry.invalidate_all_page_revisions();

        Ok(structure_update(entry))
    }

    /// Turns pages clockwise on top of what each carries. Alone among structure
    /// commands it moves no page: the turn is each page's rewritten `/Rotate`.
    pub fn rotate_pages(
        &self,
        document_id: u64,
        page_numbers: &[i32],
        degrees: i32,
    ) -> Result<PdfStructureUpdate, String> {
        let turn = quarter_turn(degrees)?;
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        entry.ensure_editable()?;
        let indices = validate_distinct_pages(page_numbers, entry.page_ids.len(), "a rotation")?;

        if turn == 0 {
            return Ok(structure_update(entry));
        }

        // Every page is read before any is turned: a load failure refuses the
        // whole edit, since SetRotation cannot fail once the page is in hand.
        let mut turned = Vec::with_capacity(indices.len());

        for index in &indices {
            let page =
                entry.document.pages().get(*index as i32).map_err(|error| {
                    format!("PDFium could not load page {}: {error}", index + 1)
                })?;

            turned.push(quarter_turn_rotation(
                page_rotation_degrees(&page) as i32 + turn,
            ));
        }

        for (index, rotation) in indices.iter().zip(turned) {
            let measured = {
                let mut page = entry
                    .document
                    .pages_mut()
                    .get(*index as i32)
                    .map_err(|error| {
                        format!("PDFium could not load page {}: {error}", index + 1)
                    })?;

                page.set_rotation(rotation);
                // PDFium updates the dimensions as it sets the rotation, so
                // reading here spares `page_infos` a second load of each page.
                measure_page(&page)
            };
            let page_id = entry.page_ids[*index];

            // The one edit that re-shapes a page: it writes the geometry memo,
            // others only fill it, and bumps the revision, page by page.
            entry.page_geometry.insert(page_id, measured);
            entry.bump_page_revision(page_id);
        }

        Ok(structure_update(entry))
    }

    /// Deletes the given pages, first copying them — and the session state
    /// with them — into a stash under `stash_id` for a later restore.
    pub fn delete_pages(
        &self,
        document_id: u64,
        page_numbers: &[i32],
        stash_id: u64,
    ) -> Result<PdfStructureUpdate, String> {
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        entry.ensure_editable()?;
        let indices = validate_pages_to_delete(page_numbers, entry.page_ids.len())?;

        // A save before undo may close the source. Finish copying and reading
        // back the entire selection before touching the page tree.
        let stash_document = detached_pages(
            self.pdfium,
            &entry.document,
            &indices,
            Headed::Home,
            entry.linked,
        )?;

        let mut bookmarks = Vec::new();
        bookmarks_on_pages(
            &collect_bookmark_siblings(entry.document.bookmarks().root()),
            &indices.iter().copied().collect(),
            &mut Vec::new(),
            &mut bookmarks,
        );

        if stash_document.pages().len() as usize != indices.len() {
            return Err("PDFium did not keep every page in the undo copy".into());
        }

        // A single page can only fail before removal. A later page in a batch
        // can fail to load after others have gone, so keep rollback for batches.
        let snapshot = (indices.len() > 1).then(|| entry.snapshot()).transpose()?;
        let undo = entry.take_page_undo(snapshot.as_ref());
        let mut remaining = entry.page_ids.len();

        for &index in indices.iter().rev() {
            remaining -= 1;
            let removed = entry
                .document
                .pages_mut()
                .get(index as i32)
                .and_then(|page| page.delete());
            // FPDFPage_Delete has no return value. Check the tree itself before
            // shifting the page ids that subsequent edits will trust.
            if removed.is_err() || entry.document.pages().len() as usize != remaining {
                let cause = format!("PDFium could not delete page {}", index + 1);
                return Err(match snapshot {
                    Some(bytes) => self.restore_document_snapshot(entry, bytes, cause),
                    None => cause,
                });
            }
        }

        let mut pages = Vec::with_capacity(indices.len());

        for index in indices.iter().rev() {
            let page_id = entry.page_ids.remove(*index);

            pages.push(StashedPage {
                position: *index as i32 + 1,
                page_id,
                marks: entry.marks.remove(&page_id).unwrap_or_default(),
                revision: entry.revisions.remove(&page_id).unwrap_or(0),
                owned: entry
                    .owned_content
                    .as_mut()
                    .and_then(|state| state.per_page.remove(&page_id)),
                page_number_stamp: entry
                    .owned_content
                    .as_mut()
                    .and_then(|state| state.page_number_stamps.remove(&page_id)),
                padding_number: entry
                    .owned_content
                    .as_mut()
                    .and_then(|state| state.padding_numbers.remove(&page_id)),
                // A deleted copy leaves the document; the guard follows it out.
                merged: entry.merged_page_ids.remove(&page_id),
                foreign: entry.foreign_page_ids.remove(&page_id),
            });
        }
        // Ascending — the order their copies sit in the stash document.
        pages.reverse();

        entry.stashes.insert(
            stash_id,
            PageStash {
                document: stash_document,
                pages,
                bookmarks,
            },
        );
        entry.needs_compaction = true;
        entry.pages_changed(undo);

        Ok(structure_update(entry))
    }

    /// The restored pages are copies, so a bookmark aimed at a deleted page
    /// still names the old object. Best effort: the pages are back either way,
    /// and a failure here leaves only the bookmark unresolved, as before.
    fn relink_restored_bookmarks(&self, entry: &mut OpenDocument, bookmarks: &[outline::Relink]) {
        if bookmarks.is_empty() {
            return;
        }

        let outline = collect_bookmark_siblings(entry.document.bookmarks().root());
        let dangling: Vec<outline::Relink> = bookmarks
            .iter()
            .filter(|relink| {
                let mut items = outline.as_slice();
                let mut found = None;

                for &index in &relink.path {
                    found = items.get(index);
                    items = found.map_or(&[], |item| item.items.as_slice());
                }

                found.is_some_and(|item| item.page_number.is_none())
            })
            .cloned()
            .collect();

        if dangling.is_empty() {
            return;
        }

        let Ok(bytes) = entry.document.save_to_bytes() else {
            return;
        };
        let Ok(Some(bytes)) = outline::relink_pages(&bytes, &dangling) else {
            return;
        };
        let Ok(reloaded) = self.pdfium.load_pdf_from_byte_vec(bytes, None) else {
            return;
        };

        if reloaded.pages().len() as usize != entry.page_ids.len() {
            return;
        }

        if let Some(state) = &entry.owned_content {
            if Self::verify_owned_tail(&reloaded, &entry.page_ids, state, None, &mut |_, _| {})
                .is_err()
            {
                return;
            }
        }

        entry.document = reloaded;
        entry.clean_snapshot = None;
    }

    /// Drops the stashes of undone inserts the reader has branched away from:
    /// no redo can reach them, and each holds a copy of its pages. An id with
    /// no stash is nothing to drop, which a repeated discard is.
    pub fn discard_stashes(&self, document_id: u64, stash_ids: &[u64]) -> Result<(), String> {
        // Closing a stash's document is PDFium work, so under the store's lock.
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;

        for stash_id in stash_ids {
            entry.stashes.remove(stash_id);
            entry.page_number_stashes.remove(stash_id);
            entry.bookmark_stashes.remove(stash_id);
        }

        Ok(())
    }

    pub fn restore_pages(
        &self,
        document_id: u64,
        stash_id: u64,
    ) -> Result<PdfStructureUpdate, String> {
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        entry.ensure_editable()?;
        let Some(stash) = entry.stashes.remove(&stash_id) else {
            return Err("there are no stashed pages under this undo entry".into());
        };

        // LIFO undo should have the document back in shape, but the caller is a
        // browser: prove every recorded position fits before touching PDFium.
        let fits = stash.pages.iter().enumerate().all(|(offset, stashed)| {
            stashed.position >= 1 && stashed.position as usize <= entry.page_ids.len() + offset + 1
        });

        if !fits {
            entry.stashes.insert(stash_id, stash);
            return Err("the stashed pages do not fit this document".into());
        }

        let mut next_page_ids = entry.page_ids.clone();

        for stashed in &stash.pages {
            next_page_ids.insert(stashed.position as usize - 1, stashed.page_id);
        }

        let prospective = entry.owned_content.as_ref().map(|state| {
            let mut prospective = state.clone();

            for stashed in &stash.pages {
                if let Some(tail) = &stashed.owned {
                    prospective.per_page.insert(stashed.page_id, tail.clone());
                }
                if let Some(stamp) = &stashed.page_number_stamp {
                    prospective
                        .page_number_stamps
                        .insert(stashed.page_id, stamp.clone());
                }
                if let Some(number) = &stashed.padding_number {
                    prospective
                        .padding_numbers
                        .insert(stashed.page_id, number.clone());
                }
            }

            prospective
        });

        let cached = entry.page_undo.take().and_then(|base| {
            let document = base.restore(
                self.pdfium,
                &next_page_ids,
                &entry.page_geometry,
                prospective.as_ref(),
            )?;
            entry.document = document;
            Some(base)
        });
        let mut clean = None;
        if cached.is_none() {
            clean = match self.import_stash(entry, &stash, &next_page_ids, prospective.as_ref()) {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    entry.stashes.insert(stash_id, stash);
                    return Err(error);
                }
            };
        }

        entry.owned_content = prospective;
        entry.page_ids = next_page_ids;
        for stashed in &stash.pages {
            if !stashed.marks.is_empty() {
                entry.marks.insert(stashed.page_id, stashed.marks.clone());
            }

            if stashed.merged {
                entry.merged_page_ids.insert(stashed.page_id);
            }

            if stashed.foreign {
                entry.foreign_page_ids.insert(stashed.page_id);
            }

            entry.revisions.insert(stashed.page_id, stashed.revision);
        }

        if let Some(base) = cached {
            base.finish(entry);
        } else {
            entry.invalidate_all_page_revisions();
            entry.clean_snapshot = clean;
            self.relink_restored_bookmarks(entry, &stash.bookmarks);
        }

        Ok(structure_update(entry))
    }

    fn import_stash(
        &self,
        entry: &mut OpenDocument,
        stash: &PageStash,
        next_page_ids: &[u64],
        owned: Option<&OwnedContentState>,
    ) -> Result<Option<DocumentSnapshot>, String> {
        let snapshot = entry.snapshot()?;
        let restored = (|| {
            for (offset, stashed) in stash.pages.iter().enumerate() {
                entry
                    .document
                    .pages_mut()
                    .copy_page_from_document(&stash.document, offset as i32, stashed.position - 1)
                    .map_err(|error| {
                        format!(
                            "PDFium could not restore page {}: {error}",
                            stashed.position
                        )
                    })?;
            }

            // Detach before the stash closes, checking every owned layer.
            self.reread_pages(&entry.document, next_page_ids, owned)
        })();
        let (document, bytes) =
            restored.map_err(|error| self.restore_document_snapshot(entry, snapshot, error))?;
        entry.document = document;
        entry.needs_compaction = false;
        Ok(bytes)
    }

    /// Inserts a blank page at 1-based `index`, sized from the unrotated
    /// dimensions of the page that will follow it — or precede it, at the end.
    /// In a document of several files it joins `section`, or the file before it.
    pub fn insert_blank_page(
        &self,
        document_id: u64,
        index: i32,
        section: Option<u64>,
    ) -> Result<PdfStructureUpdate, String> {
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        entry.ensure_editable()?;
        entry.check_section(section)?;
        let page_count = entry.page_ids.len();
        // One past the end is a position too, so the check is page_index's
        // with the count stretched by one.
        let Some(slot) = page_index(index, page_count + 1) else {
            return Err(format!("a page cannot go to position {index}"));
        };

        // A neighbour can be expensive to parse just to size a blank.
        let neighbor_index = slot.min(page_count.saturating_sub(1));
        let measured = entry
            .page_ids
            .get(neighbor_index)
            .and_then(|id| entry.page_geometry.get(id));
        let (width, height) = if let Some(info) = measured {
            if info.rotation == 90.0 || info.rotation == 270.0 {
                (info.height, info.width)
            } else {
                (info.width, info.height)
            }
        } else {
            let page = entry
                .document
                .pages()
                .get(neighbor_index as i32)
                .map_err(|error| {
                    format!("PDFium could not load page {}: {error}", neighbor_index + 1)
                })?;

            unrotated_page_size(&page)
        };
        let page = entry
            .document
            .pages_mut()
            .create_page_at_index(
                PdfPagePaperSize::Custom(PdfPoints::new(width), PdfPoints::new(height)),
                slot as i32,
            )
            .map_err(|error| format!("PDFium could not create the blank page: {error}"))?;

        let measured = measure_page(&page);
        drop(page);
        let mut undo = entry.take_page_undo(None);
        let page_id = entry.next_page_id;
        if let Some(base) = &mut undo {
            base.record_blank(page_id, width, height);
        }

        entry.next_page_id += 1;
        entry.page_geometry.insert(page_id, measured);
        entry.page_ids.insert(slot, page_id);
        entry.sections_inserted(slot, 1, section);

        if let Some(state) = entry.owned_content.as_mut() {
            // Owned but bare: no layer covers a page inserted after an apply,
            // and a blank page has no content of its own to base on.
            state.per_page.insert(
                page_id,
                OwnedTailState {
                    base_objects: 0,
                    segments: Vec::new(),
                },
            );
        }

        entry.pages_changed(undo);

        Ok(structure_update(entry))
    }

    pub(super) fn record_inserted_pages(
        entry: &mut OpenDocument,
        slot: usize,
        merged: &[bool],
    ) -> Result<(), String> {
        let count = merged.len();
        // What the document really grew by, rather than what was asked for:
        // `page_ids` is the list every later command trusts against.
        let grown_by = (entry.document.pages().len() as usize).saturating_sub(entry.page_ids.len());

        if grown_by != count {
            return Err(format!(
                "PDFium added {grown_by} pages where {count} were asked for"
            ));
        }

        // A copied page carries its source's content; with a layer owned, each
        // new page takes an owned-but-bare record based on that content.
        let mut new_base_objects = match &entry.owned_content {
            Some(_) => (0..count)
                .map(|offset| {
                    let index = (slot + offset) as i32;
                    entry
                        .document
                        .pages()
                        .get(index)
                        .map(|page| page.objects().len())
                        .map_err(|error| {
                            format!(
                                "PDFium could not inspect inserted page {}: {error}",
                                index + 1
                            )
                        })
                })
                .collect::<Result<Vec<_>, _>>()?,
            None => Vec::new(),
        }
        .into_iter();

        for (offset, &copy_only) in merged.iter().enumerate() {
            let page_id = entry.next_page_id;

            entry.next_page_id += 1;
            entry.page_ids.insert(slot + offset, page_id);

            // A copy of owned content, out of the layers' reach: while it
            // stays, the document's file may only be exported to, never saved.
            if copy_only {
                entry.merged_page_ids.insert(page_id);
            }

            if let Some(state) = entry.owned_content.as_mut() {
                state.per_page.insert(
                    page_id,
                    OwnedTailState {
                        base_objects: new_base_objects
                            .next()
                            .expect("one measured base count per inserted page"),
                        segments: Vec::new(),
                    },
                );
            }
        }

        Ok(())
    }

    /// The sidebar's copy-and-paste; PDFium cannot import into itself, so the
    /// pages detour through a scratch document, as a delete's stash does.
    pub fn duplicate_pages(
        &self,
        document_id: u64,
        page_numbers: &[i32],
        index: i32,
        section: Option<u64>,
    ) -> Result<PdfStructureUpdate, String> {
        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;
        entry.ensure_editable()?;
        entry.check_section(section)?;
        let page_count = entry.page_ids.len();
        let sources = validate_distinct_pages(page_numbers, page_count, "an insert")?;
        // One past the end is a position too, exactly as a blank page's is.
        let Some(slot) = page_index(index, page_count + 1) else {
            return Err(format!("a page cannot go to position {index}"));
        };

        // PDFium cannot import into the document itself. The scratch stays
        // open until the document is read back with the copies in, so it
        // needs detaching only to drop a pop-up's link to the original.
        let scratch = if entry.linked.dead_links(Headed::Home) {
            detached_pages(
                self.pdfium,
                &entry.document,
                &sources,
                Headed::Home,
                entry.linked,
            )?
        } else {
            copied_pages(self.pdfium, &entry.document, &sources)?
        };
        // The copy may fail partway; snapshot first so a failure rolls the
        // document back whole, as every multi-page structure change does.
        let before = ImportRollback::of(entry)?;

        if let Err(error) = entry.document.pages_mut().copy_page_range_from_document(
            &scratch,
            0..=(sources.len() - 1) as i32,
            slot as i32,
        ) {
            return Err(before.roll_back(
                self,
                entry,
                format!("PDFium could not insert the copies: {error}"),
            ));
        }

        // Read while `page_ids` still stands as the sources were named.
        let merged = copy_only_pages(entry, &sources);
        let foreign: Vec<bool> = sources
            .iter()
            .map(|source| entry.foreign_page_ids.contains(&entry.page_ids[*source]))
            .collect();

        if let Err(error) = Self::record_inserted_pages(entry, slot, &merged) {
            return Err(before.roll_back(self, entry, error));
        }

        // A copy of an added file's page is still that file's content.
        for (offset, &from_file) in foreign.iter().enumerate() {
            if from_file {
                entry.foreign_page_ids.insert(entry.page_ids[slot + offset]);
            }
        }

        entry.sections_inserted(slot, sources.len(), section);

        if let Err(error) = self.finish_import(entry) {
            return Err(before.roll_back(self, entry, error));
        }

        Ok(structure_update(entry))
    }

    /// The sidebar's drag onto another tab: pages copied from another open
    /// document as the reader has it, marks and all. The source is only read,
    /// and a redo restores the undo's stash, so it may be closed by then.
    pub fn insert_pages_from_document(
        &self,
        document_id: u64,
        source_document_id: u64,
        page_numbers: &[i32],
        index: i32,
        section: Option<u64>,
    ) -> Result<PdfStructureUpdate, String> {
        // Within one document a drag reorders and a paste duplicates; this is
        // also what keeps the two entries below disjoint.
        if document_id == source_document_id {
            return Err("a document cannot take pages from itself".into());
        }

        let mut documents = self.lock_documents()?;
        let source_count = open_entry(&documents, source_document_id)?.page_ids.len();
        let sources = validate_distinct_pages(page_numbers, source_count, "an insert")?;
        let page_count = open_entry(&documents, document_id)?.page_ids.len();
        // One past the end is a position too, exactly as a blank page's is.
        let Some(slot) = page_index(index, page_count + 1) else {
            return Err(format!("a page cannot go to position {index}"));
        };
        let [Some(entry), Some(source)] =
            documents.get_disjoint_mut([&document_id, &source_document_id])
        else {
            return Err("PDF document is no longer open".into());
        };
        entry.ensure_editable()?;
        entry.check_section(section)?;
        let copy = lent_copy(
            self.pdfium,
            &source.document,
            &sources,
            source.output_flattens()?,
            source.linked,
        )?;
        let merged = copy_only_pages(source, &sources);
        // The import may fail partway; snapshot first so a failure rolls the
        // document back whole, as every multi-page structure change does.
        let before = ImportRollback::of(entry)?;
        let imported = match &copy {
            Some(copy) => entry.document.pages_mut().copy_page_range_from_document(
                copy,
                0..=(sources.len() - 1) as i32,
                slot as i32,
            ),
            None => entry.document.pages_mut().copy_pages_from_document(
                &source.document,
                &page_range_argument(&sources),
                slot as i32,
            ),
        };

        if let Err(error) = imported {
            return Err(before.roll_back(
                self,
                entry,
                format!("PDFium could not insert the pages: {error}"),
            ));
        }

        if let Err(error) = Self::record_inserted_pages(entry, slot, &merged) {
            return Err(before.roll_back(self, entry, error));
        }

        // Pages carried from another tab are a paste, not a file added: they
        // join a file of this one and leave its save as it was.
        entry.sections_inserted(slot, sources.len(), section);
        entry.linked = entry.linked.with(source.linked);

        if let Err(error) = self.finish_import(entry) {
            return Err(before.roll_back(self, entry, error));
        }

        Ok(structure_update(entry))
    }

    /// A new document of the chosen pages, as the reader has them, built in
    /// memory with no file, like a blank one. Copies of pages a layer stamped
    /// leave it export-only, as they would any document they were pasted into.
    pub fn extract_pages(
        &self,
        source_document_id: u64,
        page_numbers: &[i32],
    ) -> Result<PdfDocumentInfo, String> {
        let (bytes, merged, flatten) = {
            // PDFium work like any other, so under the store's lock — given
            // back before `open_marked` takes it again.
            let documents = self.lock_documents()?;
            let source = open_entry(&documents, source_document_id)?;
            let sources =
                validate_distinct_pages(page_numbers, source.page_ids.len(), "a new document")?;
            let flatten = source.output_flattens()?;
            let whole = if flatten {
                signatures::whole_flattened(self.pdfium, &source.document, &sources, source.linked)?
            } else {
                None
            };
            let bytes = detached_bytes(
                self.pdfium,
                whole.as_ref().unwrap_or(&source.document),
                &sources,
                Headed::Away,
                source.linked,
            )?;

            // Drawn in already where the document had to be flattened whole.
            (
                bytes,
                copy_only_pages(source, &sources),
                flatten && whole.is_none(),
            )
        };
        // Byte work, so off the lock.
        let bytes = if flatten {
            signatures::flattened_bytes(bytes)?
        } else {
            bytes
        };

        self.open_marked(bytes, None, &merged)
    }
}

/// Which of `sources` (0-based) a copy may not be saved over a file with: a
/// copy of a page carrying a layer this session owns, or of such a copy.
fn copy_only_pages(entry: &OpenDocument, sources: &[usize]) -> Vec<bool> {
    sources
        .iter()
        .map(|source| {
            let page_id = entry.page_ids[*source];

            entry.merged_page_ids.contains(&page_id)
                || entry.owned_content.as_ref().is_some_and(|state| {
                    state
                        .per_page
                        .get(&page_id)
                        .is_some_and(|tail| !tail.segments.is_empty())
                })
        })
        .collect()
}
