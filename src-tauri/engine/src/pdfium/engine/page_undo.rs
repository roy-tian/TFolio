use super::*;

// Limit work under the shared PDFium lock when undoing a long run of edits.
const MAX_REPLAY_EDITS: usize = 64;

/// A run of deletions and blank insertions shares one PDFium input. Other
/// edits retire it through content_changed, even if the page ids stay put.
pub(super) struct PageUndo {
    bytes: Arc<Vec<u8>>,
    pages: Vec<u64>,
    blank_sizes: HashMap<u64, (f32, f32)>,
}

enum ReplayEdit {
    Delete(i32),
    Blank {
        slot: i32,
        id: u64,
        width: f32,
        height: f32,
    },
}

impl OpenDocument {
    pub(super) fn take_page_undo(
        &mut self,
        rollback: Option<&DocumentSnapshot>,
    ) -> Option<PageUndo> {
        self.page_undo.take().or_else(|| {
            let DocumentSnapshot::Shared(bytes) = rollback.or(self.clean_snapshot.as_ref())? else {
                return None;
            };
            Some(PageUndo {
                bytes: Arc::clone(bytes),
                pages: self.page_ids.clone(),
                blank_sizes: HashMap::new(),
            })
        })
    }

    pub(super) fn pages_changed(&mut self, undo: Option<PageUndo>) {
        self.invalidate_all_page_revisions();
        self.page_undo = undo;
    }
}

impl PageUndo {
    pub(super) fn record_blank(&mut self, id: u64, width: f32, height: f32) {
        // An inherited CropBox can shrink the visible size. Reusing that
        // measurement as the MediaBox would crop the blank a second time.
        self.blank_sizes.insert(id, (width, height));
    }

    // Reject incompatible stashes and long runs before PDFium parses any
    // pages that the fallback would never need to touch.
    fn plan(&self, target: &[u64]) -> Option<Vec<ReplayEdit>> {
        if self.pages.len().abs_diff(target.len()) > MAX_REPLAY_EDITS {
            return None;
        }

        let mut edits = Vec::new();
        let mut original = self.pages.iter().peekable();
        let mut slot = 0;
        while slot < target.len() || original.peek().is_some() {
            if original.peek().copied() == target.get(slot) {
                original.next();
                slot += 1;
                continue;
            }

            if edits.len() == MAX_REPLAY_EDITS {
                return None;
            }

            let index = i32::try_from(slot).ok()?;
            if let Some((&id, &(width, height))) = target
                .get(slot)
                .and_then(|id| self.blank_sizes.get_key_value(id))
            {
                edits.push(ReplayEdit::Blank {
                    slot: index,
                    id,
                    width,
                    height,
                });
                slot += 1;
            } else {
                original.next()?;
                edits.push(ReplayEdit::Delete(index));
            }
        }
        Some(edits)
    }

    pub(super) fn restore(
        &self,
        pdfium: &'static Pdfium,
        target: &[u64],
        geometry: &HashMap<u64, PdfPageInfo>,
        owned: Option<&OwnedContentState>,
    ) -> Option<PdfDocument<'static>> {
        let edits = self.plan(target)?;
        let (mut document, _) = DocumentSnapshot::Shared(Arc::clone(&self.bytes))
            .load(pdfium)
            .ok()?;
        if document.pages().len() as usize != self.pages.len() {
            return None;
        }

        let mut count = self.pages.len();
        for edit in edits {
            match edit {
                ReplayEdit::Blank {
                    slot,
                    id,
                    width,
                    height,
                } => {
                    let expected = geometry.get(&id)?;
                    let page = document
                        .pages_mut()
                        .create_page_at_index(
                            PdfPagePaperSize::Custom(PdfPoints::new(width), PdfPoints::new(height)),
                            slot,
                        )
                        .ok()?;
                    // The new parent in the page tree can supply different inherited boxes.
                    let actual = measure_page(&page);
                    if actual.width != expected.width
                        || actual.height != expected.height
                        || actual.rotation != expected.rotation
                    {
                        return None;
                    }
                    count += 1;
                }
                ReplayEdit::Delete(slot) => {
                    document.pages_mut().get(slot).ok()?.delete().ok()?;
                    count -= 1;
                }
            }
            if document.pages().len() as usize != count {
                return None;
            }
        }

        if let Some(state) = owned {
            PdfiumEngine::verify_owned_tail(&document, target, state, None, &mut |_, _| {}).ok()?;
        }
        Some(document)
    }

    pub(super) fn finish(self, entry: &mut OpenDocument) {
        if self.pages == entry.page_ids {
            entry.invalidate_all_page_revisions();
            entry.needs_compaction = false;
            entry.clean_snapshot = Some(DocumentSnapshot::Shared(self.bytes));
        } else {
            entry.needs_compaction = true;
            entry.pages_changed(Some(self));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_budget_counts_insertions_and_deletions_before_loading_the_pdf() {
        let mut base = PageUndo {
            bytes: Arc::default(),
            pages: (0..68).collect(),
            blank_sizes: HashMap::new(),
        };
        assert_eq!(base.plan(&base.pages[64..]).unwrap().len(), 64);
        assert!(base.plan(&base.pages[65..]).is_none());

        // The net page count alone would let this 65-edit plan through.
        base.record_blank(68, 200.0, 300.0);
        assert!(base.plan(&[68, 64, 65, 66, 67]).is_none());
        assert!(base.plan(&[68, 63, 64, 65, 66, 67]).is_some());

        let mut unknown = base.pages.clone();
        unknown.push(69);
        assert!(base.plan(&unknown).is_none());
    }
}
