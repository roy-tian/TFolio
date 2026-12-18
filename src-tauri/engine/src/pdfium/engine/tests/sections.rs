use std::io::Read;
use zip::ZipArchive;

use super::support::*;
use super::*;
use crate::pdfium::archive::{ArchiveOptions, ImageFormat};
use crate::pdfium::compress::CompressionOptions;

/// A window of its own: the file source tests release and evict theirs.
const SCOPE: &str = "sections";

/// File sources live in one registry for every window; tests that add them
/// run one at a time, as the file source tests do.
fn sections_test_guard() -> MutexGuard<'static, ()> {
    static GUARD: Mutex<()> = Mutex::new(());

    GUARD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_files(engine: &PdfiumEngine, paths: Vec<PathBuf>) -> Vec<u64> {
    engine
        .read_sources(SCOPE, paths, false)
        .expect("the files should be read")
        .into_iter()
        .map(|info| info.id.expect("every file should be readable"))
        .collect()
}

fn options() -> sections::FileOptions {
    sections::FileOptions {
        smart_padding: false,
    }
}

fn write_file(directory: &Path, name: &str, bytes: Vec<u8>) -> PathBuf {
    let path = directory.join(name);

    fs::write(&path, bytes).expect("the file should write to disk");
    path
}

fn sections_of(update: &PdfStructureUpdate) -> Vec<(u64, String)> {
    update
        .sections
        .iter()
        .map(|section| (section.id, section.title.clone()))
        .collect()
}

fn page_sections(update: &PdfStructureUpdate) -> Vec<Option<u64>> {
    update.pages.iter().map(|page| page.section).collect()
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn added_files_land_before_the_index_each_a_file_of_its_own() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-insert");
    let own = engine
        .open(outlined_three_page_pdf())
        .expect("PDFium should open the document");
    let added = banded_pdf(&[20, 60]);
    let added_prints = {
        let opened = engine
            .open(added.clone())
            .expect("PDFium should open the file");

        page_fingerprints(engine, opened.id, 2)
    };
    let ids = read_files(
        engine,
        vec![
            write_file(&directory, "added.pdf", added),
            write_file(&directory, "outlined.pdf", outlined_three_page_pdf()),
        ],
    );

    let update = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            1,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the files should be added");

    assert_eq!(update.num_pages, 8);
    assert!(update.has_foreign_pages);
    assert_eq!(
        sections_of(&update),
        vec![
            (1, "added.pdf".to_string()),
            (2, "outlined.pdf".to_string()),
            (0, "own.pdf".to_string()),
        ]
    );
    assert_eq!(
        page_sections(&update),
        vec![
            Some(1),
            Some(1),
            Some(2),
            Some(2),
            Some(2),
            Some(0),
            Some(0),
            Some(0)
        ]
    );
    // Each file's bookmark follows its page: the document's own chapter was
    // page 3 and is now page 8, the added copy's lands on its own page 3.
    assert_eq!(update.sections[2].outline[0].page_number, Some(8));
    assert_eq!(update.sections[1].outline[0].page_number, Some(5));
    assert_eq!(page_fingerprints(engine, own.id, 8)[0..2], added_prints[..]);
    // Consumed: the pages are the document's own copies now.
    assert!(engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids[..1],
            1,
            "own.pdf",
            options(),
            &HashMap::new()
        )
        .is_err());

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn files_inserted_inside_a_single_file_join_it_as_pages_and_stay_savable() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-insert-interior");
    let own_path = write_file(&directory, "own.pdf", outlined_three_page_pdf());
    let own = engine
        .open_from_path(own_path.clone())
        .expect("PDFium should open the document");
    let added = banded_pdf(&[20, 60]);
    let added_prints = {
        let opened = engine
            .open(added.clone())
            .expect("PDFium should open the file");

        page_fingerprints(engine, opened.id, 2)
    };
    let ids = read_files(
        engine,
        vec![
            write_file(&directory, "added.pdf", added),
            write_file(&directory, "outlined.pdf", outlined_three_page_pdf()),
        ],
    );

    // Between page 1 and page 2 of a single-file document: pages join the file
    // directly with no SectionBook, no file bookmarks, and direct save kept.
    let update = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            2,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("interior file drop should insert as pages");

    assert_eq!(update.num_pages, 8);
    assert!(!update.has_foreign_pages);
    assert!(update.sections.is_empty());
    assert!(page_sections(&update).iter().all(Option::is_none));
    // Own bookmark shifted from page 3 to page 8; no duplicate file bookmarks.
    assert_eq!(update.outline.len(), 1);
    assert_eq!(update.outline[0].page_number, Some(8));
    assert_eq!(page_fingerprints(engine, own.id, 8)[1..3], added_prints[..]);

    engine
        .save(own.id)
        .expect("a single-file document with interior-inserted pages stays directly savable");
    let reopened = engine
        .open(fs::read(&own_path).expect("saved PDF should exist"))
        .expect("saved PDF should reopen");
    assert_eq!(reopened.num_pages, 8);
    assert_eq!(reopened.outline.len(), 1);
    assert_eq!(reopened.outline[0].page_number, Some(8));

    // Undo deletes the inserted pages under its stash; redo brings them back.
    let undone = engine
        .delete_pages(own.id, &[2, 3, 4, 5, 6], 1)
        .expect("undo should remove the inserted pages");
    assert_eq!(undone.num_pages, 3);
    assert!(undone.sections.is_empty());
    assert_eq!(undone.outline[0].page_number, Some(3));

    let redone = engine
        .restore_pages(own.id, 1)
        .expect("redo should restore the inserted pages");
    assert_eq!(redone.num_pages, 8);
    assert!(!redone.has_foreign_pages);
    assert!(redone.sections.is_empty());

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn files_inserted_inside_a_section_join_that_section_without_parting_it() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-insert-interior-multi");
    let own = engine
        .open(banded_pdf(&[10, 30]))
        .expect("PDFium should open the document");
    let padded = sections::FileOptions {
        smart_padding: true,
    };
    let second_ids = read_files(
        engine,
        vec![write_file(&directory, "second.pdf", banded_pdf(&[50, 70]))],
    );
    let combined = engine
        .insert_sources(
            SCOPE,
            own.id,
            &second_ids,
            3,
            "own.pdf",
            padded,
            &HashMap::new(),
        )
        .expect("second file should be added at the end");
    assert_eq!(
        sections_of(&combined),
        vec![(0, "own.pdf".to_string()), (1, "second.pdf".to_string())]
    );
    assert!(combined.padding.is_empty());

    // Inserting a 1-page file between page 1 and page 2 of `own.pdf` joins
    // `own.pdf` without parting it, turning its page count odd (so padding now
    // closes page 3 before `second.pdf`).
    let insert_ids = read_files(
        engine,
        vec![write_file(&directory, "insert.pdf", banded_pdf(&[90]))],
    );
    let inserted = engine
        .insert_sources(
            SCOPE,
            own.id,
            &insert_ids,
            2,
            "own.pdf",
            padded,
            &HashMap::new(),
        )
        .expect("interior insert should join the enclosing section");

    assert_eq!(inserted.num_pages, 5);
    assert_eq!(
        sections_of(&inserted),
        vec![(0, "own.pdf".to_string()), (1, "second.pdf".to_string())]
    );
    assert_eq!(
        page_sections(&inserted),
        vec![Some(0), Some(0), Some(0), Some(1), Some(1)]
    );
    assert_eq!(
        inserted
            .padding
            .iter()
            .map(|sheet| sheet.after)
            .collect::<Vec<_>>(),
        vec![3]
    );

    let undone = engine
        .delete_pages(own.id, &[2], 2)
        .expect("undo should remove the inserted page");
    assert_eq!(undone.num_pages, 4);
    assert_eq!(
        page_sections(&undone),
        vec![Some(0), Some(0), Some(1), Some(1)]
    );
    assert!(undone.padding.is_empty());

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_signed_file_inserted_as_pages_still_requires_an_answer_and_stays_protected() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-signed-interior");
    let own_path = write_file(&directory, "own.pdf", two_page_pdf());
    let own = engine
        .open_from_path(own_path.clone())
        .expect("PDFium should open the document");
    let signed_path = write_file(&directory, "signed.pdf", signed_pdf());
    let ids = read_files(engine, vec![signed_path.clone()]);

    assert!(engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            2,
            "own.pdf",
            options(),
            &HashMap::new()
        )
        .is_err());

    let inserted = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            2,
            "own.pdf",
            options(),
            &HashMap::from([(ids[0], SignatureDecision::Flatten)]),
        )
        .expect("the answered signed file should insert as pages");

    assert_eq!(inserted.num_pages, 3);
    assert!(!inserted.has_foreign_pages);
    assert!(inserted.sections.is_empty());

    // The signed source file stays protected from writes, while the unsigned
    // target document itself remains directly savable.
    let refused = engine
        .export_to(own.id, &signed_path)
        .expect_err("a Save As over the signed source file should be refused");
    assert_eq!(refused, super::super::signatures::EXPORT_SIGNED_ERROR);
    engine
        .save(own.id)
        .expect("saving the unsigned target document should succeed");

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_document_with_added_files_saves_only_as_a_new_file_with_a_bookmark_each() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-save");
    let own_path = write_file(&directory, "own.pdf", outlined_three_page_pdf());
    let own = engine
        .open_from_path(own_path.clone())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[20, 60]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            4,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");

    let refused = engine
        .save(own.id)
        .expect_err("a save over the document's own file should be refused");
    assert!(refused.contains("new file"), "{refused}");

    let refused = engine
        .export_to(own.id, &own_path)
        .expect_err("a Save As over the document's own file should be refused");
    assert_eq!(refused, io::EXPORT_COPY_ONLY_ERROR);

    let combined = directory.join("combined.pdf");
    let outcome = engine
        .export_to(own.id, &combined)
        .expect("a Save As should write the combined document");
    assert!(outcome.saved_to_source());

    let reopened = engine
        .open_from_path(combined)
        .expect("the combined file should open");
    let titles: Vec<_> = reopened
        .outline
        .iter()
        .map(|item| (item.title.clone(), item.page_number))
        .collect();

    assert_eq!(
        titles,
        vec![
            ("own.pdf".to_string(), Some(1)),
            ("added.pdf".to_string(), Some(4)),
        ]
    );
    assert_eq!(reopened.outline[0].items[0].title, "Chapter");
    assert_eq!(reopened.outline[0].items[0].page_number, Some(3));

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn writing_the_files_bookmarks_leaves_the_pages_as_pdfium_saved_them() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-outline-roundtrip");
    let own = engine
        .open_from_path(write_file(&directory, "own.pdf", banded_pdf(&[20, 60])))
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[110]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");

    // The bookmarks go in through lopdf's reparse and rewrite of PDFium's
    // output, which must change nothing a page shows.
    let combined = directory.join("combined.pdf");
    engine
        .export_to(own.id, &combined)
        .expect("a Save As should write the combined document");
    let reopened = engine
        .open_from_path(combined)
        .expect("the combined file should open");

    assert!(!reopened.outline.is_empty());
    assert_eq!(
        page_fingerprints(engine, reopened.id, 3),
        page_fingerprints(engine, own.id, 3),
        "the outline pass leaves every page rendering exactly as it did"
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn an_undone_insert_lets_the_file_save_again_and_a_redo_brings_its_files_back() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-undo");
    let own_path = write_file(&directory, "own.pdf", two_page_pdf());
    let own = engine
        .open_from_path(own_path)
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(
            &directory,
            "added.pdf",
            banded_pdf(&[20, 60, 100]),
        )],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");

    // The undo of an insert deletes its run under the entry's stash.
    let undone = engine
        .delete_pages(own.id, &[3, 4, 5], 7)
        .expect("the added pages should go");
    assert!(!undone.has_foreign_pages);
    // One file shows, no longer several.
    assert_eq!(undone.sections.len(), 1);
    assert!(undone.file_options.is_none());
    engine
        .save(own.id)
        .expect("the file alone saves over itself again");

    let redone = engine
        .restore_pages(own.id, 7)
        .expect("the redo should bring the pages back");
    assert!(redone.has_foreign_pages);
    assert_eq!(redone.sections.len(), 2);
    assert_eq!(
        page_sections(&redone),
        vec![Some(0), Some(0), Some(1), Some(1), Some(1)]
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn pages_move_between_files_by_the_layout_and_new_ones_join_the_file_named() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-layout");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[20, 60]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");

    // Page 1 dropped between the added file's two pages joins that file.
    let moved = engine
        .reorder_pages(own.id, &[2, 3, 1, 4], Some(&[0, 1, 1, 1]))
        .expect("the reorder should land");
    assert_eq!(
        page_sections(&moved),
        vec![Some(0), Some(1), Some(1), Some(1)]
    );
    assert!(engine
        .reorder_pages(own.id, &[1, 2, 3, 4], Some(&[0, 1]))
        .is_err());
    assert!(engine
        .reorder_pages(own.id, &[1, 2, 3, 4], Some(&[0, 9, 1, 1]))
        .is_err());
    // A file stands whole: no reorder parts it, by the layout or as it lies.
    assert!(engine
        .reorder_pages(own.id, &[1, 2, 3, 4], Some(&[1, 0, 1, 1]))
        .is_err());
    assert!(engine.reorder_pages(own.id, &[2, 1, 3, 4], None).is_err());

    let blank = engine
        .insert_blank_page(own.id, 2, Some(1))
        .expect("the blank page should land");
    assert_eq!(page_sections(&blank)[1], Some(1));

    // Unnamed, a new page joins the file before it.
    let defaulted = engine
        .insert_blank_page(own.id, 6, None)
        .expect("the blank page should land");
    assert_eq!(page_sections(&defaulted)[5], Some(1));
    assert!(engine.insert_blank_page(own.id, 1, Some(9)).is_err());

    // Among one file's pages, a page named for another joins that file instead.
    let among = engine
        .insert_blank_page(own.id, 4, Some(0))
        .expect("the blank page should land");
    assert_eq!(page_sections(&among)[3], Some(1));

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_copy_of_an_added_page_is_still_another_file_s() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-copy");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[20]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");
    engine
        .duplicate_pages(own.id, &[3], 1, Some(0))
        .expect("the copy should land");

    // The original goes; the copy keeps the document from its own file.
    let left = engine
        .delete_pages(own.id, &[4], 3)
        .expect("the original should go");
    assert!(left.has_foreign_pages);

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_file_takes_a_new_name_but_never_an_empty_one() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-rename");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[20]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");

    let renamed = engine
        .rename_section(own.id, 1, "  Appendix  ")
        .expect("the rename should land");
    assert_eq!(renamed.sections[1].title, "Appendix");
    assert!(engine.rename_section(own.id, 1, "   ").is_err());
    assert!(engine.rename_section(own.id, 9, "Other").is_err());

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_signed_file_is_added_only_once_its_signatures_are_answered_for() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-signed");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let signed_path = write_file(&directory, "signed.pdf", signed_pdf());
    let ids = read_files(engine, vec![signed_path.clone()]);

    assert!(engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            1,
            "own.pdf",
            options(),
            &HashMap::new()
        )
        .is_err());

    let added = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            1,
            "own.pdf",
            options(),
            &HashMap::from([(ids[0], SignatureDecision::Flatten)]),
        )
        .expect("the answered file should be added");
    assert_eq!(added.num_pages, 3);

    // Its source is released, yet the signed file stays out of every write.
    let refused = engine
        .export_to(own.id, &signed_path)
        .expect_err("a Save As over the signed file should be refused");
    assert_eq!(refused, super::super::signatures::EXPORT_SIGNED_ERROR);

    fs::remove_dir_all(directory).ok();
}

// The file's own copy flattens it whole where a widget under its field shows
// a seal: a copy of its pages alone would hold no field to tell it by.
#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn an_added_file_s_seal_under_its_field_is_drawn_in() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-signed-kid");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "signed.pdf", kid_signed_pdf())],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            1,
            "own.pdf",
            options(),
            &HashMap::from([(ids[0], SignatureDecision::Flatten)]),
        )
        .expect("the answered file should be added");

    let seal = rendered_rgb(engine, own.id)
        .pixels()
        .filter(|pixel| pixel[0] > 200 && pixel[1] < 80 && pixel[2] < 80)
        .count();
    assert!(seal > 0);
    assert_eq!(
        with_page(engine, own.id, 1, |page| page
            .annotations()
            .iter()
            .map(|annotation| annotation.annotation_type())
            .collect::<Vec<_>>()),
        [PdfPageAnnotationType::Link]
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_split_by_bookmarks_is_offered_where_the_split_would_cut() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-split-offer");
    let outlined = engine
        .open(outlined_three_page_pdf())
        .expect("PDFium should open the document");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");

    assert!(outlined.splits_by_bookmarks);
    assert!(!own.splits_by_bookmarks);

    // Files of no bookmarks of their own split by their names, as a Save As
    // writes one each.
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[20]))],
    );
    let added = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");
    assert!(added.splits_by_bookmarks);

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn each_signed_file_of_a_batch_takes_its_own_answer() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-signed-each");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let paths = vec![
        write_file(&directory, "flattened.pdf", signed_pdf()),
        write_file(&directory, "plain.pdf", banded_pdf(&[100])),
        write_file(&directory, "kept.pdf", signed_pdf()),
    ];
    let ids = read_files(engine, paths);

    // One answer does not stand for another signed file, and a file with no
    // signature needs none.
    assert!(engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::from([(ids[0], SignatureDecision::Flatten)]),
        )
        .is_err());

    let added = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::from([
                (ids[0], SignatureDecision::Flatten),
                (ids[2], SignatureDecision::Keep),
            ]),
        )
        .expect("every signed file is answered");
    assert_eq!(added.num_pages, 5);

    let widgets = |page_number| {
        with_page(engine, own.id, page_number, |page| {
            page.annotations()
                .iter()
                .filter(|annotation| annotation.annotation_type() == PdfPageAnnotationType::Widget)
                .count()
        })
    };

    assert_eq!(widgets(3), 0, "the flattened file's seal is page content");
    assert_eq!(widgets(5), 1, "the kept file keeps its signature field");

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn an_added_file_left_alone_keeps_its_bookmarks_in_a_save_as() {
    let _guard = sections_test_guard();

    // With no other file left to tell it from, its bookmarks stand as they are,
    // with no bookmark of its name above them.
    let engine = test_engine();
    let directory = scratch_directory("sections-left-alone");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(
            &directory,
            "outlined.pdf",
            outlined_three_page_pdf(),
        )],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");

    let left = engine
        .delete_pages(own.id, &[1, 2], 7)
        .expect("the document's own pages should go");
    // The one file left is still said, with the bookmarks a Save As writes.
    assert_eq!(left.sections.len(), 1);
    assert_eq!(left.sections[0].title, "outlined.pdf");
    assert!(!left.sections[0].outline.is_empty());
    assert!(left.has_foreign_pages);

    let saved = directory.join("left.pdf");
    engine
        .export_to(own.id, &saved)
        .expect("a Save As should write what is left");
    let reopened = engine
        .open_from_path(saved)
        .expect("the written file should open");
    let titles: Vec<_> = reopened
        .outline
        .iter()
        .map(|item| (item.title.clone(), item.page_number))
        .collect();

    assert_eq!(titles, vec![("Chapter".to_string(), Some(3))]);

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_file_that_cannot_be_added_leaves_the_document_as_it_was() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-rollback");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let changing = write_file(&directory, "changing.pdf", banded_pdf(&[20]));
    let ids = read_files(
        engine,
        vec![
            write_file(&directory, "steady.pdf", banded_pdf(&[60])),
            changing.clone(),
        ],
    );

    // Let the second go from memory, then change it on disk.
    engine.unload_sources(SCOPE);
    fs::write(&changing, banded_pdf(&[20, 60])).expect("the file should change");

    let refused = engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect_err("a changed file should be refused");
    assert_eq!(refused, SOURCE_CHANGED);

    let after = engine
        .rotate_pages(own.id, &[1], 0)
        .expect("the document should still answer");
    assert_eq!(after.num_pages, 2);
    assert!(!after.has_foreign_pages);
    assert!(after.sections.is_empty());
    assert!(page_sections(&after).iter().all(Option::is_none));

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_document_back_to_one_file_adds_the_next_under_the_name_it_has_now() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-resume");
    let own = engine
        .open(two_page_pdf())
        .expect("PDFium should open the document");
    let first = read_files(
        engine,
        vec![write_file(&directory, "first.pdf", banded_pdf(&[20]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &first,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");
    engine
        .delete_pages(own.id, &[3], 5)
        .expect("the undo should take the file out");

    let second = read_files(
        engine,
        vec![write_file(&directory, "second.pdf", banded_pdf(&[60]))],
    );
    let added = engine
        .insert_sources(
            SCOPE,
            own.id,
            &second,
            3,
            "renamed.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the next file should be added");

    assert_eq!(
        sections_of(&added),
        vec![
            (0, "renamed.pdf".to_string()),
            (2, "second.pdf".to_string())
        ]
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_save_as_pads_a_file_that_would_leave_the_next_on_an_even_page() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-padding");
    let own = engine
        .open(banded_pdf(&[20]))
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![
            write_file(&directory, "even.pdf", banded_pdf(&[40, 60])),
            write_file(&directory, "odd.pdf", banded_pdf(&[80, 100, 120])),
            write_file(&directory, "last.pdf", banded_pdf(&[140])),
        ],
    );
    let padded = sections::FileOptions {
        smart_padding: true,
    };

    let added = engine
        .insert_sources(SCOPE, own.id, &ids, 2, "own.pdf", padded, &HashMap::new())
        .expect("the files should be added");
    // The document itself takes no blank page; only what a Save As writes does,
    // which the viewer is told of to show it.
    assert_eq!(added.num_pages, 7);
    assert_eq!(added.file_options, Some(padded));
    assert_eq!(
        added
            .padding
            .iter()
            .map(|sheet| sheet.after)
            .collect::<Vec<_>>(),
        vec![1, 6]
    );

    let written = directory.join("padded.pdf");
    engine
        .export_to(own.id, &written)
        .expect("a Save As should write the padded document");
    let reopened = engine
        .open_from_path(written)
        .expect("the padded file should open");
    let starts: Vec<_> = reopened
        .outline
        .iter()
        .map(|item| (item.title.clone(), item.page_number))
        .collect();

    assert_eq!(reopened.num_pages, 9);
    assert_eq!(
        starts,
        vec![
            ("own.pdf".to_string(), Some(1)),
            ("even.pdf".to_string(), Some(3)),
            ("odd.pdf".to_string(), Some(5)),
            ("last.pdf".to_string(), Some(9)),
        ]
    );
    let blanks: Vec<_> = (1..=reopened.num_pages)
        .filter(|&page| rendered_darkness(engine, reopened.id, page) == 0)
        .collect();
    assert_eq!(blanks, vec![2, 8]);

    // Off, the files run on as they stand.
    let unpadded = sections::FileOptions {
        smart_padding: false,
    };
    let set = engine
        .set_file_options(own.id, unpadded)
        .expect("the options should change");
    assert_eq!(set.file_options, Some(unpadded));

    let plain = directory.join("plain.pdf");
    engine
        .export_to(own.id, &plain)
        .expect("a Save As should write the unpadded document");
    assert_eq!(
        engine
            .open_from_path(plain)
            .expect("the unpadded file should open")
            .num_pages,
        7
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn pages_still_shown_as_several_files_save_only_as_a_new_file() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-several");
    let own_path = write_file(&directory, "own.pdf", two_page_pdf());
    let own = engine
        .open_from_path(own_path)
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[20]))],
    );

    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            3,
            "own.pdf",
            options(),
            &HashMap::new(),
        )
        .expect("the file should be added");
    // The own file's second page joins the added file, whose own page then goes.
    engine
        .reorder_pages(own.id, &[1, 2, 3], Some(&[0, 1, 1]))
        .expect("the layout should land");
    let left = engine
        .delete_pages(own.id, &[3], 4)
        .expect("the added page should go");

    assert!(left.has_foreign_pages);
    assert_eq!(left.sections.len(), 2);
    assert!(engine.save(own.id).is_err());

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn an_a4_copy_of_several_files_keeps_their_blanks_and_bookmarks() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-a4");
    let own = engine
        .open(banded_pdf(&[20]))
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "added.pdf", banded_pdf(&[60, 100]))],
    );
    let padded = sections::FileOptions {
        smart_padding: true,
    };

    engine
        .insert_sources(SCOPE, own.id, &ids, 2, "own.pdf", padded, &HashMap::new())
        .expect("the file should be added");

    let fitted = engine
        .fit_to_a4(own.id, |_, _| {})
        .expect("the pages should fit")
        .expect("nobody stopped it")
        .document;
    let starts: Vec<_> = fitted
        .outline
        .iter()
        .map(|item| (item.title.clone(), item.page_number))
        .collect();

    assert_eq!(fitted.num_pages, 4);
    assert_eq!(
        starts,
        vec![
            ("own.pdf".to_string(), Some(1)),
            ("added.pdf".to_string(), Some(3)),
        ]
    );

    fs::remove_dir_all(directory).ok();
}

/// `outlined.pdf` (three pages, a "Chapter" bookmark) as the document's own,
/// and `second.pdf` (two pages) added after it.
fn own_and_second(engine: &PdfiumEngine, directory: &Path, smart_padding: bool) -> PdfDocumentInfo {
    let own = engine
        .open(outlined_three_page_pdf())
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(directory, "second.pdf", two_page_pdf())],
    );
    let options = sections::FileOptions { smart_padding };

    engine
        .insert_sources(SCOPE, own.id, &ids, 4, "own.pdf", options, &HashMap::new())
        .expect("the file should be added");
    own
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn archive_names_keep_the_sheet_numbers_shown_after_a_blank() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-archive-names");
    let own = own_and_second(engine, &directory, true);
    let images = ArchiveOptions::Images {
        image_format: ImageFormat::Png,
        dpi: 72,
        pages: vec![4],
    };

    for (options, extension, count) in [(images, "png", 1), (ArchiveOptions::Pages, "pdf", 5)] {
        let destination = directory.join(format!("{extension}.zip"));
        assert!(engine
            .export_archive(own.id, &destination, options, |_, _| {})
            .unwrap());
        let mut zip = ZipArchive::new(fs::File::open(destination).unwrap()).unwrap();

        assert_eq!(zip.len(), count);
        assert!(zip.by_name(&format!("0005.{extension}")).is_ok());
        assert!(zip.by_name(&format!("0004.{extension}")).is_err());
    }

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_compressed_copy_of_added_files_is_what_a_save_as_writes() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-compress");
    let own = own_and_second(engine, &directory, true);
    let compressed = directory.join("compressed.pdf");

    assert!(engine
        .export_compressed(
            own.id,
            &compressed,
            CompressionOptions { image_quality: 100 },
            |_, _| {}
        )
        .expect("the compressed copy should be written"));

    let reopened = engine
        .open_from_path(compressed)
        .expect("the compressed copy should open");
    let titles: Vec<_> = reopened
        .outline
        .iter()
        .map(|item| (item.title.clone(), item.page_number))
        .collect();

    // The second file starts on page 5, past the blank the odd first leaves.
    assert_eq!(reopened.num_pages, 6);
    assert_eq!(
        titles,
        vec![
            ("own.pdf".to_string(), Some(1)),
            ("second.pdf".to_string(), Some(5)),
        ]
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_split_by_bookmarks_of_added_files_makes_a_pdf_of_each() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-split");
    let own = own_and_second(engine, &directory, false);
    let destination = directory.join("split.zip");

    assert!(engine
        .export_archive(own.id, &destination, ArchiveOptions::Bookmarks, |_, _| {})
        .expect("the split should be written"));

    let mut zip = ZipArchive::new(fs::File::open(destination).unwrap()).unwrap();

    assert_eq!(zip.len(), 2);

    for (name, pages, first) in [
        ("001-own.pdf", 3, "own.pdf"),
        ("002-second.pdf", 2, "second.pdf"),
    ] {
        let mut bytes = Vec::new();

        zip.by_name(name)
            .unwrap_or_else(|_| panic!("the split should hold {name}"))
            .read_to_end(&mut bytes)
            .unwrap();

        let part = engine.open(bytes).expect("each part should open");

        assert_eq!(part.num_pages, pages);
        assert_eq!(part.outline[0].title, first);
        engine.close(part.id).unwrap();
    }

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run fonts:download`"]
fn smart_padding_blanks_follow_page_number_blank_rules_across_exports_and_duplex() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-a4-blank");
    // Non-blank pages so `blank_numbered: false` hides only the padding blank:
    // File 1 has 3 pages (odd -> padding blank after page 3), File 2 has 2 pages.
    let own = engine
        .open(banded_pdf(&[20, 40, 60]))
        .expect("PDFium should open the document");
    let ids = read_files(
        engine,
        vec![write_file(&directory, "second.pdf", banded_pdf(&[80, 100]))],
    );
    engine
        .insert_sources(
            SCOPE,
            own.id,
            &ids,
            4,
            "own.pdf",
            FileOptions {
                smart_padding: true,
            },
            &HashMap::new(),
        )
        .expect("the file should be added");

    let read_text = |doc_id: u64, page: i32| {
        let documents = engine.lock_documents().unwrap();
        documents[&doc_id]
            .document
            .pages()
            .get(page)
            .unwrap()
            .text()
            .unwrap()
            .all()
    };

    // 1. Count and show: blank sheet 4 carries `— 4 —`, second file starts at `— 5 —`,
    // and duplex anchors follow physical sheet parity (blank=even/BottomLeft, file2 p1=odd/BottomRight).
    assert!(engine
        .apply_page_numbers(
            own.id,
            PageNumbersConfig {
                mode: PageNumbersMode::Duplex,
                position: PageNumbersPosition::BottomCenter,
                range: None,
                start: None,
                smart_color: false,
                blank_numbered: true,
                blank_counted: true,
            },
        )
        .expect("the pages should be numbered"));

    let padding = engine.padding_sheets(own.id).unwrap();
    assert_eq!(padding.len(), 1);
    assert_eq!(padding[0].after, 3);
    assert_eq!(
        padding[0].page_number,
        Some(PaddingPageNumber {
            text: "— 4 —".into(),
            anchor: PageNumberAnchor::BottomLeft,
        })
    );

    // Save As stamps the padding blank with `— 4 —` and file 2 page 1 with `— 5 —`.
    let saved_path = directory.join("saved-show.pdf");
    engine.export_to(own.id, &saved_path).unwrap();
    let saved = engine.open_from_path(saved_path).unwrap();
    assert_eq!(saved.num_pages, 6);
    assert!(read_text(saved.id, 2).contains('3'));
    assert!(
        read_text(saved.id, 3).contains('4'),
        "got {:?}",
        read_text(saved.id, 3)
    );
    assert!(
        read_text(saved.id, 4).contains('5'),
        "got {:?}",
        read_text(saved.id, 4)
    );
    assert!(
        read_text(saved.id, 5).contains('6'),
        "got {:?}",
        read_text(saved.id, 5)
    );
    engine.close(saved.id).unwrap();

    // A4 copy matches Save As: 6 pages, blank sheet 4 carries `— 4 —`, file 2 starts at `— 5 —`.
    let fitted = engine
        .fit_to_a4(own.id, |_, _| {})
        .expect("the pages should fit")
        .expect("nobody stopped it")
        .document;
    assert_eq!(fitted.num_pages, 6);
    assert!(
        read_text(fitted.id, 3).contains('4'),
        "got {:?}",
        read_text(fitted.id, 3)
    );
    assert!(
        read_text(fitted.id, 4).contains('5'),
        "got {:?}",
        read_text(fitted.id, 4)
    );
    assert!(
        read_text(fitted.id, 5).contains('6'),
        "got {:?}",
        read_text(fitted.id, 5)
    );
    engine.close(fitted.id).unwrap();

    // 2. Count and hide: blank sheet 4 stays bare, yet still counts so file 2 starts at `— 5 —`.
    assert!(engine
        .apply_page_numbers(
            own.id,
            PageNumbersConfig {
                mode: PageNumbersMode::Duplex,
                position: PageNumbersPosition::BottomCenter,
                range: None,
                start: None,
                smart_color: false,
                blank_numbered: false,
                blank_counted: true,
            },
        )
        .expect("count-and-hide should apply"));
    assert_eq!(engine.padding_sheets(own.id).unwrap()[0].page_number, None);

    let hidden_path = directory.join("saved-hide.pdf");
    engine.export_to(own.id, &hidden_path).unwrap();
    let hidden = engine.open_from_path(hidden_path).unwrap();
    assert_eq!(hidden.num_pages, 6);
    assert!(
        read_text(hidden.id, 3).trim().is_empty(),
        "hidden blank should stay bare"
    );
    assert!(
        read_text(hidden.id, 4).contains('5'),
        "got {:?}",
        read_text(hidden.id, 4)
    );
    assert!(
        read_text(hidden.id, 5).contains('6'),
        "got {:?}",
        read_text(hidden.id, 5)
    );
    engine.close(hidden.id).unwrap();

    // 3. Skip counting: blank sheet 4 stays bare and uncounted (file 2 starts at `— 4 —`),
    // yet duplex still places file 2 page 1 on the odd physical sheet's outer edge (BottomRight).
    assert!(engine
        .apply_page_numbers(
            own.id,
            PageNumbersConfig {
                mode: PageNumbersMode::Duplex,
                position: PageNumbersPosition::BottomCenter,
                range: None,
                start: None,
                smart_color: false,
                blank_numbered: false,
                blank_counted: false,
            },
        )
        .expect("skip should apply"));
    assert_eq!(engine.padding_sheets(own.id).unwrap()[0].page_number, None);

    let skipped_path = directory.join("saved-skip.pdf");
    engine.export_to(own.id, &skipped_path).unwrap();
    let skipped = engine.open_from_path(skipped_path).unwrap();
    assert_eq!(skipped.num_pages, 6);
    assert!(read_text(skipped.id, 3).trim().is_empty());
    assert!(
        read_text(skipped.id, 4).contains('4'),
        "got {:?}",
        read_text(skipped.id, 4)
    );
    assert!(
        read_text(skipped.id, 5).contains('5'),
        "got {:?}",
        read_text(skipped.id, 5)
    );
    engine.close(skipped.id).unwrap();

    // Verify duplex stamp anchor for file 2 page 1 (physical sheet 5 -> odd -> BottomRight).
    {
        let documents = engine.lock_documents().unwrap();
        let entry = &documents[&own.id];
        let file2_first_id = entry.page_ids[3];
        let stamp = &entry.owned_content.as_ref().unwrap().page_number_stamps[&file2_first_id];
        assert_eq!(stamp.anchor, PageNumberAnchor::BottomRight);
        assert_eq!(stamp.text, "— 4 —");
    }

    // 4. Range starting after the padding blank (pages 4-5, start: None) uses
    // physical sheet position 5 for page 4, and leaves the blank before it bare.
    assert!(engine
        .apply_page_numbers(
            own.id,
            PageNumbersConfig {
                mode: PageNumbersMode::Duplex,
                position: PageNumbersPosition::BottomCenter,
                range: Some((4, 5)),
                start: None,
                smart_color: false,
                blank_numbered: true,
                blank_counted: true,
            },
        )
        .expect("ranged page numbers after padding blank should apply"));
    assert_eq!(engine.padding_sheets(own.id).unwrap()[0].page_number, None);
    {
        let documents = engine.lock_documents().unwrap();
        let entry = &documents[&own.id];
        let stamps = &entry.owned_content.as_ref().unwrap().page_number_stamps;
        assert!(!stamps.contains_key(&entry.page_ids[2]));
        assert_eq!(stamps[&entry.page_ids[3]].text, "— 5 —");
        assert_eq!(
            stamps[&entry.page_ids[3]].anchor,
            PageNumberAnchor::BottomRight
        );
        assert_eq!(stamps[&entry.page_ids[4]].text, "— 6 —");
        assert_eq!(
            stamps[&entry.page_ids[4]].anchor,
            PageNumberAnchor::BottomLeft
        );
    }

    // 4b. With `blank_counted: false`, a range starting after the padding blank
    // must NOT count the preceding blank into its starting number, while duplex
    // still tracks the physical sheet position.
    assert!(engine
        .apply_page_numbers(
            own.id,
            PageNumbersConfig {
                mode: PageNumbersMode::Duplex,
                position: PageNumbersPosition::BottomCenter,
                range: Some((4, 5)),
                start: None,
                smart_color: false,
                blank_numbered: false,
                blank_counted: false,
            },
        )
        .expect("uncounted ranged page numbers after padding blank should apply"));
    {
        let documents = engine.lock_documents().unwrap();
        let entry = &documents[&own.id];
        let stamps = &entry.owned_content.as_ref().unwrap().page_number_stamps;
        assert_eq!(stamps[&entry.page_ids[3]].text, "— 4 —");
        assert_eq!(
            stamps[&entry.page_ids[3]].anchor,
            PageNumberAnchor::BottomRight
        );
        assert_eq!(stamps[&entry.page_ids[4]].text, "— 5 —");
        assert_eq!(
            stamps[&entry.page_ids[4]].anchor,
            PageNumberAnchor::BottomLeft
        );
    }

    // 5. Turning smart_padding off and re-applying the same config renumbers without blanks.
    let skip_config = PageNumbersConfig {
        mode: PageNumbersMode::Duplex,
        position: PageNumbersPosition::BottomCenter,
        range: None,
        start: None,
        smart_color: false,
        blank_numbered: false,
        blank_counted: false,
    };
    assert!(engine
        .apply_page_numbers(own.id, skip_config.clone())
        .unwrap());
    engine
        .set_file_options(
            own.id,
            FileOptions {
                smart_padding: false,
            },
        )
        .unwrap();
    assert!(engine
        .apply_page_numbers(own.id, skip_config)
        .expect("re-applying after toggling smart_padding should rebuild"));
    {
        let documents = engine.lock_documents().unwrap();
        let entry = &documents[&own.id];
        let file2_first_id = entry.page_ids[3];
        let stamp = &entry.owned_content.as_ref().unwrap().page_number_stamps[&file2_first_id];
        // Now physical sheet 4 -> even -> BottomLeft.
        assert_eq!(stamp.anchor, PageNumberAnchor::BottomLeft);
    }

    // 6. Moving a page to the adjacent file in identity order changes padding
    // layout, so re-applying the same config rebuilds and returns updated padding.
    let show_config = PageNumbersConfig {
        mode: PageNumbersMode::Duplex,
        position: PageNumbersPosition::BottomCenter,
        range: None,
        start: None,
        smart_color: false,
        blank_numbered: true,
        blank_counted: true,
    };
    let updated = engine
        .set_file_options(
            own.id,
            FileOptions {
                smart_padding: true,
            },
        )
        .unwrap();
    let s0 = updated.sections[0].id;
    let s1 = updated.sections[1].id;
    let before = engine
        .apply_page_numbers_with_progress(own.id, show_config.clone(), None, |_, _| {})
        .expect("show_config should apply");
    assert!(before.applied);
    assert_eq!(before.padding.len(), 1);
    assert_eq!(before.padding[0].after, 3);

    // Move page 3 from File 1 to File 2 without changing page order:
    // File 1 now has 2 pages (even -> no padding blank).
    engine
        .reorder_pages(own.id, &[1, 2, 3, 4, 5], Some(&[s0, s0, s1, s1, s1]))
        .expect("identity-order section reassignment should succeed");
    let after = engine
        .apply_page_numbers_with_progress(own.id, show_config, None, |_, _| {})
        .expect("re-applying same config after identity-order section change should rebuild");
    assert!(after.applied);
    assert!(after.padding.is_empty());
    {
        let documents = engine.lock_documents().unwrap();
        let entry = &documents[&own.id];
        let stamps = &entry.owned_content.as_ref().unwrap().page_number_stamps;
        assert_eq!(stamps[&entry.page_ids[3]].text, "— 4 —");
        assert_eq!(stamps[&entry.page_ids[4]].text, "— 5 —");
    }

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn merged_files_make_a_new_document_of_their_pages_alone() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-merge");
    let ids = read_files(
        engine,
        vec![
            write_file(&directory, "added.pdf", banded_pdf(&[20, 60])),
            write_file(&directory, "outlined.pdf", outlined_three_page_pdf()),
        ],
    );

    let merged = engine
        .merge_sources(SCOPE, &ids, "Untitled.pdf", options(), &HashMap::new())
        .expect("the files should merge");

    assert_eq!(merged.num_pages, 5);
    assert_eq!(merged.path, None);
    assert!(merged.has_foreign_pages);
    // No page of its own, so no file of its own is listed.
    let titles: Vec<_> = merged
        .sections
        .iter()
        .map(|section| section.title.as_str())
        .collect();
    assert_eq!(titles, vec!["added.pdf", "outlined.pdf"]);
    assert_eq!(merged.sections[1].outline[0].page_number, Some(5));
    assert_eq!(merged.file_options, Some(options()));
    // Consumed: the pages are the new document's own copies now.
    assert!(engine
        .merge_sources(SCOPE, &ids, "Untitled.pdf", options(), &HashMap::new())
        .is_err());

    let written = directory.join("merged.pdf");
    engine
        .export_to(merged.id, &written)
        .expect("a Save As should write the merged document");
    let reopened = engine
        .open_from_path(written)
        .expect("the merged file should open");
    let bookmarks: Vec<_> = reopened
        .outline
        .iter()
        .map(|item| (item.title.clone(), item.page_number))
        .collect();

    assert_eq!(
        bookmarks,
        vec![
            ("added.pdf".to_string(), Some(1)),
            ("outlined.pdf".to_string(), Some(3)),
        ]
    );

    fs::remove_dir_all(directory).ok();
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn a_refused_merge_leaves_no_document_and_keeps_its_files() {
    let _guard = sections_test_guard();
    let engine = test_engine();
    let directory = scratch_directory("sections-merge-refused");
    let ids = read_files(
        engine,
        vec![
            write_file(&directory, "plain.pdf", two_page_pdf()),
            write_file(&directory, "signed.pdf", signed_pdf()),
        ],
    );

    assert!(engine
        .merge_sources(SCOPE, &ids, "Untitled.pdf", options(), &HashMap::new())
        .is_err());
    // Only a merge makes a document of no pages, and the refused one is gone.
    assert!(engine
        .lock_documents()
        .unwrap()
        .values()
        .all(|entry| !entry.page_ids.is_empty()));

    let merged = engine
        .merge_sources(
            SCOPE,
            &ids,
            "Untitled.pdf",
            options(),
            &HashMap::from([(ids[1], SignatureDecision::Keep)]),
        )
        .expect("the answered files should merge");
    assert_eq!(merged.num_pages, 3);

    fs::remove_dir_all(directory).ok();
}
