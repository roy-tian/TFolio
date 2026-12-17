use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use super::support::*;
use super::DocumentSnapshot;

/// Detect a whole-document rewrite without depending on wall-clock timings.
struct Probe {
    file: Cursor<Vec<u8>>,
    read_middle: Arc<AtomicBool>,
}

impl Seek for Probe {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.file.seek(position)
    }
}

impl Read for Probe {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let start = self.file.position();
        let read = self.file.read(buffer)?;
        if (start..self.file.position()).contains(&65_536) {
            self.read_middle.store(true, Ordering::Relaxed);
        }
        Ok(read)
    }
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn blank_insertion_and_single_deletion_leave_the_neighbours_stream_unread() {
    let engine = test_engine();
    let contents = "% nothing drawn\n".repeat(8192);
    let bytes = build_pdf(&[
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".into(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".into(),
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents 4 0 R >>\nendobj\n".into(),
        format!("4 0 obj\n<< /Length {} >>\nstream\n{contents}endstream\nendobj\n", contents.len()),
    ]);
    let id = engine.open(bytes.clone()).unwrap().id;
    let read_middle = Arc::new(AtomicBool::new(false));
    let probe = Probe {
        file: Cursor::new(bytes),
        read_middle: Arc::clone(&read_middle),
    };

    {
        let mut documents = engine.lock_documents().unwrap();
        let entry = documents.get_mut(&id).unwrap();
        entry.document = engine.pdfium.load_pdf_from_reader(probe, None).unwrap();
        entry.clean_snapshot = None;
    }

    read_middle.store(false, Ordering::Relaxed);
    engine.insert_blank_page(id, 1, None).unwrap();
    engine.delete_pages(id, &[1], 1).unwrap();
    assert!(!read_middle.load(Ordering::Relaxed));

    let documents = engine.lock_documents().unwrap();
    documents[&id].document.save_to_bytes().unwrap();
    assert!(
        read_middle.load(Ordering::Relaxed),
        "a rewrite must trip the probe"
    );
    drop(documents);
    engine.close(id).unwrap();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn owned_input_leaves_no_cached_bytes_and_can_still_roll_back() {
    let engine = test_engine();
    let original = banded_pdf(&[20, 60]);
    let id = engine.open(original.clone()).unwrap().id;
    let before = page_fingerprints(engine, id, 2);

    {
        let mut documents = engine.lock_documents().unwrap();
        let entry = documents.get_mut(&id).unwrap();
        // Exercise the Windows reader overflow path without a 4 GiB fixture.
        engine
            .load_document_snapshot(entry, DocumentSnapshot::Owned(original))
            .unwrap();
        assert!(entry.clean_snapshot.is_none());

        let rollback = entry.snapshot().unwrap();
        entry.document.pages_mut().get(0).unwrap().delete().unwrap();
        engine.load_document_snapshot(entry, rollback).unwrap();
        assert!(entry.clean_snapshot.is_some());
    }

    assert_eq!(page_fingerprints(engine, id, 2), before);
    engine.close(id).unwrap();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn rollback_shares_the_last_read_until_an_edit_changes_the_document() {
    let engine = test_engine();
    let original = banded_pdf(&[20, 60]);
    let data = original.as_ptr();
    let id = engine.open(original).unwrap().id;

    {
        let mut documents = engine.lock_documents().unwrap();
        let entry = documents.get_mut(&id).unwrap();
        let snapshot = entry.snapshot().unwrap();

        assert_eq!(snapshot.as_ref().as_ptr(), data);
        engine.load_document_snapshot(entry, snapshot).unwrap();
    }

    engine.duplicate_pages(id, &[1], 2, None).unwrap();
    {
        let documents = engine.lock_documents().unwrap();
        assert!(documents[&id].clean_snapshot.is_some());
    }

    engine.delete_pages(id, &[1], 1).unwrap();
    engine.insert_blank_page(id, 1, None).unwrap();
    let before = page_fingerprints(engine, id, 3);

    {
        let mut documents = engine.lock_documents().unwrap();
        let entry = documents.get_mut(&id).unwrap();

        assert!(entry.clean_snapshot.is_none());
        let snapshot = entry.snapshot().unwrap();
        entry.document.pages_mut().get(0).unwrap().delete().unwrap();
        engine.load_document_snapshot(entry, snapshot).unwrap();
    }

    assert_eq!(page_fingerprints(engine, id, 3), before);
    engine.close(id).unwrap();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn consecutive_undos_share_the_input_through_deletes_and_blanks() {
    let engine = test_engine();
    let original = banded_pdf(&[20, 60, 100, 140]);
    let data = original.as_ptr();
    let id = engine.open(original).unwrap().id;
    let before = page_fingerprints(engine, id, 4);

    engine.delete_pages(id, &[2], 1).unwrap();
    engine.insert_blank_page(id, 2, None).unwrap();
    let with_blank = page_fingerprints(engine, id, 4);
    engine.delete_pages(id, &[1, 4], 2).unwrap();
    engine.delete_pages(id, &[1], 3).unwrap();

    engine.restore_pages(id, 3).unwrap();
    assert_eq!(page_fingerprints(engine, id, 2), with_blank[1..3]);
    engine.restore_pages(id, 2).unwrap();
    assert_eq!(page_fingerprints(engine, id, 4), with_blank);
    {
        let documents = engine.lock_documents().unwrap();
        assert!(documents[&id].clean_snapshot.is_none());
        assert!(documents[&id].needs_compaction);
    }

    // Undo the blank insertion, then the original deletion.
    engine.delete_pages(id, &[2], 4).unwrap();
    engine.restore_pages(id, 1).unwrap();
    assert_eq!(page_fingerprints(engine, id, 4), before);
    {
        let documents = engine.lock_documents().unwrap();
        let entry = &documents[&id];
        assert_eq!(
            entry.clean_snapshot.as_ref().unwrap().as_ref().as_ptr(),
            data
        );
        assert!(!entry.needs_compaction);
    }
    engine.close(id).unwrap();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn restoring_an_older_stash_keeps_intervening_edits() {
    let engine = test_engine();
    let id = engine.open(banded_pdf(&[20, 60, 100, 140])).unwrap().id;
    let original = page_fingerprints(engine, id, 4);

    engine.delete_pages(id, &[2], 1).unwrap();
    engine.rotate_pages(id, &[1], 90).unwrap();
    let rotated = page_fingerprints(engine, id, 3);
    assert_ne!(rotated[0], original[0]);

    // The batch supplies a new rollback snapshot. The older stash's page
    // isn't in it, even though its position fits.
    engine.delete_pages(id, &[2, 3], 2).unwrap();
    engine.insert_blank_page(id, 2, None).unwrap();
    engine.restore_pages(id, 1).unwrap();
    let restored = page_fingerprints(engine, id, 3);
    assert_eq!(restored[0], rotated[0]);
    assert_eq!(restored[1], original[1]);
    assert!(restored[2].iter().all(|&pixel| pixel == 255));
    engine.close(id).unwrap();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn undo_preserves_a_blanks_size_under_an_inherited_crop_box() {
    let engine = test_engine();
    let bytes = build_pdf(&[
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".into(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /CropBox [10 20 180 290] >>\nendobj\n".into(),
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>\nendobj\n".into(),
        "4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>\nendobj\n".into(),
    ]);
    let id = engine.open(bytes).unwrap().id;
    engine.insert_blank_page(id, 1, None).unwrap();
    // The structure update reports memoised dimensions even if the actual page shrank.
    let size = || {
        with_page(engine, id, 1, |page| {
            (page.width().value, page.height().value)
        })
    };
    let before = size();
    assert_eq!(before, (160.0, 250.0));

    engine.delete_pages(id, &[2], 1).unwrap();
    engine.restore_pages(id, 1).unwrap();
    assert_eq!(size(), before);
    assert!(engine.lock_documents().unwrap()[&id].page_undo.is_some());
    engine.close(id).unwrap();
}
