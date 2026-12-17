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
