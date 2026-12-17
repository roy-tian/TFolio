//! Files read for the pages a document adds: never edited, only copied into
//! the document by `insert_sources`, and let go once their pages are in.

use serde::Serialize;

use super::io::{
    fingerprint, load_merge_source, merge_bytes_limit_error, merge_file_limit_error,
    read_merge_source, Fingerprint, MergeDraft, SourceFile, MAX_MERGE_BYTES, MAX_MERGE_FILES,
    NOT_A_PDF_ERROR,
};
use super::page_import::{lent_copy, ImportRollback};
use super::page_ops::page_index;
use super::*;

/// Bytes of sources kept parsed at once, every window's together; the rest
/// are read again from disk when an insert next needs them.
const OPEN_SOURCE_BUDGET: usize = 512 * 1024 * 1024;

/// Why an insert refuses a source whose file is no longer what was read.
pub const SOURCE_CHANGED: &str = "tfolio:source-changed";

struct FileSource {
    scope: String,
    /// The reader's own file: what the fingerprint guards and errors name.
    path: PathBuf,
    /// What PDFium reads: a Word document's conversion, otherwise the file.
    read_from: PathBuf,
    fingerprint: Fingerprint,
    page_count: usize,
    /// Its signatures intact on disk: no write may replace it while added.
    signed: bool,
    linked: LinkedAnnotations,
}

/// A source out of those kept open, held while a document takes its pages.
struct TakenSource<'a> {
    document: MergeDraft<'a>,
    path: PathBuf,
    linked: LinkedAnnotations,
}

struct OpenSource {
    id: u64,
    document: PdfDocument<'static>,
    cost: usize,
}

/// Every document here is PDFium's, touched and dropped only inside the
/// documents lock; the entries alone may be read without it.
#[derive(Default)]
pub(super) struct FileSources {
    entries: HashMap<u64, FileSource>,
    /// Least recently used first.
    open: Vec<OpenSource>,
}

impl FileSources {
    pub(super) fn is_signed_source(&self, path: &Path) -> bool {
        self.entries
            .values()
            .any(|source| source.signed && same_file(&source.path, path))
    }

    fn entry(&self, scope: &str, id: u64) -> Result<&FileSource, String> {
        self.entries
            .get(&id)
            .filter(|entry| entry.scope == scope)
            .ok_or_else(|| format!("source {id} is not one of this window's"))
    }

    fn take_open(&mut self, id: u64) -> Option<PdfDocument<'static>> {
        let position = self.open.iter().position(|open| open.id == id)?;

        Some(self.open.remove(position).document)
    }

    /// The newest always stays, however large: a file over the budget alone
    /// is still one the reader can add.
    fn keep_open(&mut self, id: u64, document: PdfDocument<'static>, cost: usize) {
        self.open.push(OpenSource { id, document, cost });

        let mut total: usize = self.open.iter().map(|open| open.cost).sum();

        while total > OPEN_SOURCE_BUDGET && self.open.len() > 1 {
            total -= self.open.remove(0).cost;
        }
    }

    fn ids_in(&self, scope: &str) -> Vec<u64> {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.scope == scope)
            .map(|(id, _)| *id)
            .collect()
    }

    fn remove(&mut self, id: u64) {
        self.entries.remove(&id);
        self.open.retain(|open| open.id != id);
    }
}

fn source_cost(file: &SourceFile) -> usize {
    match file {
        SourceFile::Pdf(bytes) => bytes.len(),
        SourceFile::Image(image) => image.estimated_bytes(),
    }
}

/// What the frontend learns of a file it reads; `id` is absent where the file
/// could not be read, and `error` then says why where "unreadable" would not.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSourceInfo {
    pub(super) path: String,
    pub(super) kind: MergeSourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) id: Option<u64>,
    pub(super) pages: Vec<PdfPageInfo>,
    pub(super) outline: Vec<PdfOutlineItem>,
    pub(super) signatures: PdfSignatures,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) error: Option<MergeSourceError>,
}

impl PdfiumEngine {
    pub(super) fn lock_sources(&self) -> MutexGuard<'_, FileSources> {
        // Bookkeeping like the operations list: a poisoned lock must not leave
        // every later source unreadable.
        self.sources
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Reads each file just far enough to show its pages, keeping it parsed
    /// while the budget allows. An unreadable file is reported, not dropped.
    pub fn read_sources(
        &self,
        scope: &str,
        paths: Vec<PathBuf>,
        word_conversion: bool,
    ) -> Result<Vec<FileSourceInfo>, String> {
        self.read_sources_reporting(scope, paths, word_conversion, &mut |_, _, _| {})
    }

    /// `read_sources`, telling `on_file` of each file as it starts: how many
    /// came before it, of how many. Office conversions come first, all at
    /// once, so the first file is told of before they start.
    pub fn read_sources_reporting(
        &self,
        scope: &str,
        paths: Vec<PathBuf>,
        word_conversion: bool,
        on_file: &mut dyn FnMut(usize, usize, &Path),
    ) -> Result<Vec<FileSourceInfo>, String> {
        if paths.len() > MAX_MERGE_FILES {
            return Err(merge_file_limit_error());
        }

        let bytes: u64 = paths
            .iter()
            .filter_map(|path| fs::metadata(path).ok())
            .map(|metadata| metadata.len())
            .sum();

        if bytes > MAX_MERGE_BYTES {
            return Err(merge_bytes_limit_error());
        }

        let total = paths.len();

        // Stoppable under the inspection's target: the same Stop asks an
        // office suite to give up, whichever flow started it. Begun before
        // the first file is told of, so a Stop it shows finds the operation.
        let operation = self.begin_operation(OperationTarget::Convert(scope.to_string()));
        let cancelled = || operation.is_cancelled();

        if let Some(first) = paths.first() {
            on_file(0, total, first);
        }

        let word = self.resolve_word_documents(&paths, word_conversion, &cancelled, &mut || {});
        let read: Vec<FileSourceInfo> = paths
            .into_iter()
            .zip(word)
            .enumerate()
            .take_while(|_| !cancelled())
            .map_while(|(index, (path, word))| {
                // The first was told of before the conversions.
                if index > 0 {
                    on_file(index, total, &path);
                }

                self.read_source(scope, path, word, &cancelled)
            })
            .collect();

        // A stopped read keeps none of what it read: Stop gives the files up,
        // never adds those that happened to come first.
        if cancelled() {
            let ids: Vec<u64> = read.iter().filter_map(|info| info.id).collect();

            self.release_sources(scope, &ids);
            return Ok(Vec::new());
        }

        Ok(read)
    }

    /// `None` once the scope's work is stopped, keeping nothing.
    fn read_source(
        &self,
        scope: &str,
        path: PathBuf,
        word: crate::convert::Entry,
        cancelled: &dyn Fn() -> bool,
    ) -> Option<FileSourceInfo> {
        let kind = match word {
            crate::convert::Entry::NotWord if is_merge_image(&path) => MergeSourceKind::Image,
            crate::convert::Entry::NotWord => MergeSourceKind::Pdf,
            _ => MergeSourceKind::Word,
        };
        let refused = |error: Option<MergeSourceError>| {
            Some(FileSourceInfo {
                path: path.to_string_lossy().into_owned(),
                kind,
                id: None,
                pages: Vec::new(),
                outline: Vec::new(),
                signatures: PdfSignatures::default(),
                error,
            })
        };
        let read_from = match word {
            crate::convert::Entry::Converted(pdf) => pdf,
            crate::convert::Entry::Failed(crate::convert::ConvertError::NoConverter) => {
                return refused(Some(MergeSourceError::ConverterMissing))
            }
            crate::convert::Entry::Failed(_) => {
                return refused(Some(MergeSourceError::ConversionFailed))
            }
            crate::convert::Entry::NotWord => path.clone(),
        };
        // A conversion that PDFium then cannot read failed all the same.
        let unreadable =
            matches!(kind, MergeSourceKind::Word).then_some(MergeSourceError::ConversionFailed);
        let Some(fingerprint) = fingerprint(&path) else {
            return refused(unreadable);
        };
        // Read and decoded off the lock, which only PDFium's part needs.
        let Ok(file) = read_merge_source(&read_from) else {
            return refused(unreadable);
        };
        let cost = source_cost(&file);
        let Ok(documents) = self.lock_documents() else {
            return refused(unreadable);
        };

        // Read under the lock a window's release takes, which its host takes
        // only after stopping this: a source kept past it would never go.
        if cancelled() {
            return None;
        }

        // Only what the reader knows as a PDF: a .docx read as one, with no
        // converter on offer, is plain unreadable.
        let named_pdf = path
            .extension()
            .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"));
        let document = match load_merge_source(self.pdfium, file, &read_from) {
            Ok(document) => document,
            Err(error) if error == NOT_A_PDF_ERROR && named_pdf => {
                return refused(Some(MergeSourceError::NotAPdf))
            }
            Err(_) => return refused(unreadable),
        };
        let mut layout = document_layout(&document);

        if layout.num_pages < 1 {
            return refused(unreadable);
        }

        // A conversion is this app's own output, never a signed file.
        let scan =
            matches!(kind, MergeSourceKind::Pdf).then(|| signatures::SignatureScan::of(&document));

        if let Some(scan) = &scan {
            signatures::mark_signature_pages(scan, &document, &mut layout.pages);
        }

        let mut sources = self.lock_sources();
        let id = self.next_source_id.fetch_add(1, Ordering::Relaxed);

        sources.entries.insert(
            id,
            FileSource {
                scope: scope.to_string(),
                path: path.clone(),
                read_from,
                fingerprint,
                page_count: layout.num_pages as usize,
                signed: false,
                linked: layout.linked,
            },
        );
        sources.keep_open(id, document, cost);
        drop(sources);
        drop(documents);

        let signed = scan.as_ref().is_some_and(|scan| {
            scan.intact_in(&signatures::OpenedFile {
                path: path.clone(),
                fingerprint,
            })
        });

        if signed {
            if let Some(source) = self.lock_sources().entries.get_mut(&id) {
                source.signed = true;
            }
        }

        Some(FileSourceInfo {
            path: path.to_string_lossy().into_owned(),
            kind,
            id: Some(id),
            pages: layout.pages,
            outline: layout.outline,
            signatures: scan.map_or_else(PdfSignatures::default, |scan| scan.summary(signed)),
            error: None,
        })
    }

    /// Source `id` parsed and taken out of those kept open, read again — off
    /// the lock — if the budget let it go: the caller holds it while a
    /// document takes its pages. A later insert reads it from disk again.
    fn take_source(&self, scope: &str, id: u64) -> Result<TakenSource<'_>, String> {
        let (path, read_from, recorded, page_count, linked) = {
            let _documents = self.lock_documents()?;
            let mut sources = self.lock_sources();
            let entry = sources.entry(scope, id)?;
            let (path, read_from, recorded, page_count, linked) = (
                entry.path.clone(),
                entry.read_from.clone(),
                entry.fingerprint,
                entry.page_count,
                entry.linked,
            );

            if let Some(document) = sources.take_open(id) {
                return Ok(TakenSource {
                    document: MergeDraft::holding(self, document),
                    path,
                    linked,
                });
            }

            (path, read_from, recorded, page_count, linked)
        };

        // Its pages are what the reader was shown: a file that has changed
        // since, or gone, may have others, or fewer.
        if fingerprint(&path) != Some(recorded) {
            return Err(SOURCE_CHANGED.into());
        }

        let file = read_merge_source(&read_from)?;
        let _documents = self.lock_documents()?;
        let mut sources = self.lock_sources();

        // Released, or read back by another call, while this one read the disk.
        sources.entry(scope, id)?;

        let document = match sources.take_open(id) {
            Some(document) => document,
            None => {
                let document = load_merge_source(self.pdfium, file, &read_from)?;

                if document.pages().len() as usize != page_count {
                    return Err(SOURCE_CHANGED.into());
                }

                document
            }
        };

        Ok(TakenSource {
            document: MergeDraft::holding(self, document),
            path,
            linked,
        })
    }

    /// Lets every parsed source of `scope`'s window go, keeping their records,
    /// as the budget would: the next insert reads each file from disk again.
    pub fn unload_sources(&self, scope: &str) {
        let Ok(_documents) = self.lock_documents() else {
            return;
        };
        let mut sources = self.lock_sources();
        let ids = sources.ids_in(scope);

        sources.open.retain(|open| !ids.contains(&open.id));
    }

    /// Lets go of sources read for a document they never reached: a prompt
    /// declined, an insert refused. Another window's ids are passed over.
    pub fn release_sources(&self, scope: &str, ids: &[u64]) {
        let Ok(_documents) = self.lock_documents() else {
            return;
        };
        let mut sources = self.lock_sources();

        for id in ids {
            if sources.entry(scope, *id).is_ok() {
                sources.remove(*id);
            }
        }
    }

    /// Where a release taken now must stop: read without a lock, so a window
    /// event can take it while an insert holds every PDFium lock.
    pub fn source_release_cutoff(&self) -> u64 {
        self.next_source_id.load(Ordering::Relaxed)
    }

    /// A window's sources have nowhere to be shown once it is gone. Stop the
    /// scope's work first (`cancel_scope_work`), so an add still running
    /// keeps nothing after this. Only ids below `before` go: a release that
    /// waited for the lock must spare what the reloaded page has added since.
    pub fn release_source_scope(&self, scope: &str, before: u64) {
        let Ok(_documents) = self.lock_documents() else {
            return;
        };
        let mut sources = self.lock_sources();
        let ids = sources.ids_in(scope);

        for id in ids.into_iter().filter(|id| *id < before) {
            sources.remove(id);
        }
    }

    /// Adds files `read_sources` read to an open document, all before
    /// 1-based `index`, in order; the sources go once their pages are in. At a
    /// file boundary (either end, or between two files) each joins as a file of
    /// its own; between two pages of one file their pages join that file
    /// instead, never parting it. One step: the caller's undo deletes the whole
    /// run under its stash. Each signed source needs its own answer in
    /// `decisions`, as a new file of it would ask: its signatures cannot hold in
    /// this document either. A source with none intact is copied as it is.
    /// `own_title` names the document's own pages, should this be the first
    /// file added, and `options` how its files are laid out and saved.
    #[allow(clippy::too_many_arguments)]
    pub fn insert_sources(
        &self,
        scope: &str,
        document_id: u64,
        source_ids: &[u64],
        index: i32,
        own_title: &str,
        options: sections::FileOptions,
        decisions: &HashMap<u64, SignatureDecision>,
    ) -> Result<PdfStructureUpdate, String> {
        self.insert_sources_reporting(
            scope,
            document_id,
            source_ids,
            index,
            own_title,
            options,
            decisions,
            &mut |_, _, _| {},
        )
    }

    /// `insert_sources`, telling `on_file` of each file as its pages start
    /// going in: how many went before it, of how many.
    #[allow(clippy::too_many_arguments)]
    pub fn insert_sources_reporting(
        &self,
        scope: &str,
        document_id: u64,
        source_ids: &[u64],
        index: i32,
        own_title: &str,
        options: sections::FileOptions,
        decisions: &HashMap<u64, SignatureDecision>,
        on_file: &mut dyn FnMut(usize, usize, &Path),
    ) -> Result<PdfStructureUpdate, String> {
        if source_ids.is_empty() {
            return Err("no files to add".into());
        }

        if source_ids.len() > MAX_MERGE_FILES {
            return Err(merge_file_limit_error());
        }

        if source_ids.iter().collect::<HashSet<_>>().len() != source_ids.len() {
            return Err("a file can be added only once at a time".into());
        }

        let own_title = sections::section_title(own_title)?;
        let mut signed_paths = Vec::new();
        let mut flattened_sources = HashSet::new();

        {
            let sources = self.lock_sources();

            for id in source_ids {
                let source = sources.entry(scope, *id)?;

                if !source.signed {
                    continue;
                }

                match decisions.get(id) {
                    Some(SignatureDecision::Flatten) => {
                        flattened_sources.insert(*id);
                    }
                    Some(SignatureDecision::Keep) => {}
                    None => return Err("an added file's signatures need an answer first".into()),
                }

                signed_paths.push(source.path.clone());
            }
        }
        // Closing the document stops it between files, as any long edit stops.
        let operation = self.begin_operation(OperationTarget::Document(document_id));
        let (slot, as_files, enclosing_section, before) = {
            let mut documents = self.lock_documents()?;
            let entry = open_entry_mut(&mut documents, document_id)?;
            entry.ensure_editable()?;
            let Some(slot) = page_index(index, entry.page_ids.len() + 1) else {
                return Err(format!("a page cannot go to position {index}"));
            };
            // At a file boundary each source joins as its own file; between two
            // pages of one file the sources' pages join that file instead so a
            // file is never parted.
            let as_files = entry.between_files(slot);
            let enclosing_section = if as_files {
                None
            } else {
                entry
                    .sections
                    .as_ref()
                    .and_then(|book| book.section_of(entry.page_ids[slot - 1]))
            };
            let before = ImportRollback::of(entry)?;

            if as_files {
                if entry.sections.is_none() {
                    let outline = entry.effective_own_outline();

                    entry.sections = Some(sections::SectionBook::begin(
                        own_title,
                        &entry.page_ids,
                        &outline,
                        options,
                    ));
                } else if let Some(book) = entry.sections.as_mut() {
                    book.resume(&entry.page_ids, own_title, options);
                }
            }

            (slot, as_files, enclosing_section, before)
        };
        let mut at = slot;
        let mut added = Vec::with_capacity(source_ids.len());
        // What each file's pages came in from, the file itself or a copy of
        // it, open until the document is read back once every file is in.
        let mut lenders = Vec::with_capacity(source_ids.len());

        for (done, id) in source_ids.iter().enumerate() {
            let inserted = if operation.is_cancelled() {
                Err("the files were not added: the document closed".to_string())
            } else {
                self.take_source(scope, *id).and_then(|mut source| {
                    on_file(done, source_ids.len(), &source.path);

                    let mut documents = self.lock_documents()?;
                    let entry = open_entry_mut(&mut documents, document_id)?;
                    let file: &PdfDocument<'static> = source.document.document();
                    let count = file.pages().len() as usize;
                    let all: Vec<usize> = (0..count).collect();
                    let outline = if as_files {
                        collect_bookmark_siblings(file.bookmarks().root())
                    } else {
                        Vec::new()
                    };
                    // The file goes once copied.
                    let copy = lent_copy(
                        self.pdfium,
                        file,
                        &all,
                        flattened_sources.contains(id),
                        source.linked,
                    )?;
                    let imported = entry.document.pages_mut().copy_page_range_from_document(
                        copy.as_ref().unwrap_or(file),
                        0..=(count - 1) as i32,
                        at as i32,
                    );

                    // Held from the import on, however much of it went in.
                    match copy {
                        Some(copy) => {
                            source.document.close();
                            lenders.push(MergeDraft::holding(self, copy));
                        }
                        None => lenders.push(source.document),
                    }

                    let path = &source.path;

                    imported.map_err(|error| {
                        format!("PDFium could not add {}: {error}", path.display())
                    })?;
                    Self::record_inserted_pages(entry, at, &vec![false; count])?;

                    if as_files {
                        let ids = entry.page_ids[at..at + count].to_vec();
                        let title = path
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .and_then(|name| sections::section_title(&name).ok())
                            .unwrap_or_else(|| path.display().to_string());

                        entry
                            .sections
                            .as_mut()
                            .expect("the files began before the first was added")
                            .add(title, &ids, &outline);
                        entry.foreign_page_ids.extend(ids);
                    } else {
                        // Interior drop: pages join the enclosing file, as a
                        // cross-tab paste does, leaving save permissions intact.
                        entry.sections_inserted(at, count, enclosing_section);
                    }

                    entry.linked = entry.linked.with(source.linked);

                    Ok(count)
                })
            };

            match inserted {
                Ok(count) => {
                    at += count;
                    added.push(*id);
                }
                Err(error) => {
                    let mut documents = self.lock_documents()?;
                    let entry = open_entry_mut(&mut documents, document_id)?;

                    return Err(before.roll_back(self, entry, error));
                }
            }
        }

        let mut documents = self.lock_documents()?;
        let entry = open_entry_mut(&mut documents, document_id)?;

        if let Err(error) = self.reread(entry) {
            return Err(before.roll_back(self, entry, error));
        }

        let mut sources = self.lock_sources();

        // Their pages are this document's own copies now: an undo's stash, not
        // the source, brings them back.
        for id in added {
            sources.remove(id);
        }

        drop(sources);
        entry.signed_added.extend(signed_paths);
        entry.invalidate_all_page_revisions();

        Ok(structure_update(entry))
    }

    /// A new document of files `read_sources` read, each a file of its own and
    /// in order, built in memory with no file, like a blank one. It has no
    /// pages of its own, so it opens as its files alone and with nothing to
    /// undo; signed sources need answers as an insert's do. Refused whole: a
    /// file that cannot be added leaves no document behind.
    pub fn merge_sources(
        &self,
        scope: &str,
        source_ids: &[u64],
        own_title: &str,
        options: sections::FileOptions,
        decisions: &HashMap<u64, SignatureDecision>,
    ) -> Result<PdfDocumentInfo, String> {
        self.merge_sources_reporting(
            scope,
            source_ids,
            own_title,
            options,
            decisions,
            &mut |_, _, _| {},
        )
    }

    /// `merge_sources`, telling `on_file` of each file as `insert_sources`
    /// does.
    pub fn merge_sources_reporting(
        &self,
        scope: &str,
        source_ids: &[u64],
        own_title: &str,
        options: sections::FileOptions,
        decisions: &HashMap<u64, SignatureDecision>,
        on_file: &mut dyn FnMut(usize, usize, &Path),
    ) -> Result<PdfDocumentInfo, String> {
        let bytes = {
            // PDFium work like any other, so under the store's lock — given
            // back before `open_with_source` takes it again.
            let _documents = self.lock_documents()?;

            self.pdfium
                .create_new_pdf()
                .map_err(|error| format!("PDFium could not create a document: {error}"))?
                .save_to_bytes()
                .map_err(|error| format!("PDFium could not build the new document: {error}"))?
        };
        let id = self.open_with_source(bytes, None)?.id();

        match self.insert_sources_reporting(
            scope, id, source_ids, 1, own_title, options, decisions, on_file,
        ) {
            Ok(update) => Ok(PdfDocumentInfo::from_structure(id, update)),
            Err(error) => {
                let _ = self.close(id);

                Err(error)
            }
        }
    }
}
