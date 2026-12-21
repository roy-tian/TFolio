use super::support::*;
use super::*;

fn bitmap_ink(bitmap: &PrintBitmap) -> u64 {
    bitmap
        .bytes
        .as_chunks::<4>()
        .0
        .iter()
        .map(|px| 765_u64.saturating_sub(px[0] as u64 + px[1] as u64 + px[2] as u64))
        .sum()
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn print_snapshot_survives_closing_the_document_and_preserves_pixel_orders() {
    let engine = test_engine();
    let document = engine
        .open(minimal_pdf())
        .expect("PDFium should open the PDF");
    engine
        .add_rect(
            document.id,
            1,
            &quad(20.0, 20.0, 120.0, 120.0),
            &rect_style("#ff0000", 1.0),
        )
        .expect("PDFium should add a red rectangle");

    // Newly created marks carry the PDF Print flag so external viewers print them too.
    {
        let documents = engine.documents.lock().unwrap();
        let page = documents[&document.id].document.pages().get(0).unwrap();
        let annotation = page.annotations().get(0).unwrap();
        assert!(
            annotation.is_printed(),
            "new annotations must carry the PDF Print flag"
        );
    }

    let (job_id, pages) = engine
        .open_print_job(document.id)
        .expect("print snapshot should open");
    assert_eq!(pages.len(), 1);

    // Closing the source document must leave the print snapshot intact.
    engine.close(document.id).expect("source should close");

    let rgba = engine
        .render_print_job_page(job_id, 0, 200, 200, false, PrintPixelOrder::Rgba)
        .expect("RGBA print render should succeed after source close");
    let bgra = engine
        .render_print_job_page(job_id, 0, 200, 200, false, PrintPixelOrder::Bgra)
        .expect("BGRA print render should succeed after source close");

    assert_eq!(rgba.width, 200);
    assert_eq!(rgba.height, 200);
    assert_eq!(rgba.bytes.len(), 200 * 200 * 4);
    assert!(bitmap_ink(&rgba) > 0, "the red rectangle should be drawn");

    // A red pixel in RGBA is (255, 0, 0, 255); in BGRA it is (0, 0, 255, 255).
    let has_red_rgba = rgba
        .bytes
        .as_chunks::<4>()
        .0
        .iter()
        .any(|px| px[0] > 200 && px[1] < 20 && px[2] < 20 && px[3] == 255);
    let has_red_bgra = bgra
        .bytes
        .as_chunks::<4>()
        .0
        .iter()
        .any(|px| px[0] < 20 && px[1] < 20 && px[2] > 200 && px[3] == 255);
    assert!(
        has_red_rgba,
        "RGBA pixel order should place red in channel 0"
    );
    assert!(
        has_red_bgra,
        "BGRA pixel order should place red in channel 2"
    );

    // Rendering rotated 90 degrees clockwise respects the requested pixel size.
    let rotated = engine
        .render_print_job_page(job_id, 0, 180, 120, true, PrintPixelOrder::Bgra)
        .expect("rotated print render should succeed");
    assert_eq!(rotated.width, 180);
    assert_eq!(rotated.height, 120);
    assert!(bitmap_ink(&rotated) > 0);

    engine.close_print_job(job_id);
    assert!(
        engine
            .render_print_job_page(job_id, 0, 200, 200, false, PrintPixelOrder::Rgba)
            .is_err(),
        "a closed print job must not render"
    );
}

#[test]
#[ignore = "requires `bun run pdfium:download` and `bun run fonts:download`"]
fn print_snapshot_materializes_odd_page_padding_sheets_with_numbers() {
    let engine = test_engine();
    let dir = scratch_directory("print-padding");
    let first = dir.join("first.pdf");
    let second = dir.join("second.pdf");
    fs::write(&first, minimal_pdf()).expect("write first.pdf");
    fs::write(&second, minimal_pdf()).expect("write second.pdf");

    let doc = engine
        .open_from_path(first)
        .expect("first file should open");
    let read = engine
        .read_sources("print-test", vec![second], false)
        .expect("second file should read as source");
    let source_ids: Vec<_> = read.iter().filter_map(|item| item.id).collect();
    engine
        .insert_sources(
            "print-test",
            doc.id,
            &source_ids,
            1,
            "first.pdf",
            FileOptions {
                smart_padding: true,
            },
            &HashMap::new(),
        )
        .expect("second file should insert");

    // Stamp page numbers including blank sheets so the materialized blank gets ink.
    let config = PageNumbersConfig {
        mode: PageNumbersMode::Single,
        position: PageNumbersPosition::BottomCenter,
        range: None,
        start: Some(1),
        smart_color: false,
        blank_numbered: true,
        blank_counted: true,
    };
    engine
        .apply_page_numbers(doc.id, config)
        .expect("page numbers should apply");

    let (job_id, pages) = engine
        .open_print_job(doc.id)
        .expect("print snapshot should include padding");
    assert_eq!(
        pages.len(),
        3,
        "odd-page padding should materialize as sheet 2 of 3"
    );

    let blank_sheet = engine
        .render_print_job_page(job_id, 1, 300, 420, false, PrintPixelOrder::Rgba)
        .expect("padding sheet should render");
    assert!(
        bitmap_ink(&blank_sheet) > 0,
        "materialized blank sheet should carry its stamped page number"
    );

    engine.close_print_job(job_id);
    engine.close(doc.id).ok();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
#[ignore = "requires `bun run pdfium:download`"]
fn print_snapshot_detects_form_widgets_and_renders_them_via_ffl() {
    let engine = test_engine();
    let plain = engine
        .open(minimal_pdf())
        .expect("PDFium should open the plain PDF");
    let (plain_job, _) = engine
        .open_print_job(plain.id)
        .expect("plain print snapshot should open");
    assert!(
        !engine
            .print_job_page_has_widgets(plain_job, 0)
            .expect("plain page widget check should succeed"),
        "a plain page has no form widgets"
    );
    engine.close_print_job(plain_job);
    engine.close(plain.id).ok();

    let filled_form = build_pdf(&[
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /NeedAppearances true /DR << /Font << /Helv 5 0 R >> >> /DA (/Helv 14 Tf 0 g) >> >>\nendobj\n".into(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".into(),
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>\nendobj\n".into(),
        "4 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /V (Filled) /Rect [20 80 180 120] /F 4 /P 3 0 R /DA (/Helv 14 Tf 0 g) >>\nendobj\n".into(),
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".into(),
    ]);
    let form_doc = engine
        .open(filled_form)
        .expect("PDFium should open the form PDF");
    let (form_job, _) = engine
        .open_print_job(form_doc.id)
        .expect("form print snapshot should open");
    assert!(
        engine
            .print_job_page_has_widgets(form_job, 0)
            .expect("form page widget check should succeed"),
        "a page with a filled AcroForm widget must be flagged for raster+FFL rendering"
    );
    let rendered = engine
        .render_print_job_page(form_job, 0, 200, 200, false, PrintPixelOrder::Bgra)
        .expect("form page should render with FPDF_FFLDraw");
    assert!(
        bitmap_ink(&rendered) > 0,
        "filled form widget content should appear in the rendered print bitmap"
    );
    engine.close_print_job(form_job);
    engine.close(form_doc.id).ok();
}
