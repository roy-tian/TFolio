//! Linux native printing through GTK3's `GtkPrintOperation` and Cairo.

use std::{cell::RefCell, rc::Rc, sync::Arc};

use cairo::{Filter, Format, ImageSurface};
use gtk::{
    prelude::*, PageOrientation, PageSetup, PrintOperation, PrintOperationAction,
    PrintOperationResult, Unit,
};
use tauri::WebviewWindow;
use tfolio_engine::{PrintJob, PrintPixelOrder};

use super::{fit_page_to_area, print_bitmap_pixels, PrintOutcome, PRINT_TARGET_DPI};

type PendingOutcomeSender =
    Rc<RefCell<Option<tauri::async_runtime::Sender<Result<PrintOutcome, String>>>>>;

pub(super) async fn print_job(
    window: &WebviewWindow,
    job: Arc<PrintJob>,
    job_title: String,
    current_page: usize,
) -> Result<PrintOutcome, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let main_window = window.clone();

    window
        .run_on_main_thread(move || {
            let page_count = match i32::try_from(job.page_count()) {
                Ok(count) if count > 0 => count,
                _ => {
                    let _ = sender.try_send(Err("the document has no pages to print".into()));
                    return;
                }
            };

            let default_setup = PageSetup::new();
            if let Some(first) = job.page_size(0) {
                default_setup.set_orientation(if first.width_points > first.height_points {
                    PageOrientation::Landscape
                } else {
                    PageOrientation::Portrait
                });
            }

            let operation = PrintOperation::builder()
                .job_name(&job_title)
                .n_pages(page_count)
                .current_page((current_page as i32).clamp(0, page_count - 1))
                .default_page_setup(&default_setup)
                .embed_page_setup(true)
                .show_progress(true)
                .allow_async(true)
                .unit(Unit::Points)
                .build();

            let render_error: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
            let active_op: Rc<RefCell<Option<PrintOperation>>> = Rc::new(RefCell::new(None));
            let pending_sender: PendingOutcomeSender = Rc::new(RefCell::new(Some(sender)));

            operation.connect_begin_print(move |op, _| {
                op.set_n_pages(page_count);
            });

            {
                let job = Arc::clone(&job);
                let render_error = Rc::clone(&render_error);
                operation.connect_draw_page(move |op, context, page_nr| {
                    let result = draw_page(&job, context, page_nr);
                    if let Err(error) = result {
                        *render_error.borrow_mut() = Some(error);
                        op.cancel();
                    }
                });
            }

            {
                let render_error = Rc::clone(&render_error);
                let active_op = Rc::clone(&active_op);
                let pending_sender = Rc::clone(&pending_sender);
                operation.connect_done(move |op, result| {
                    active_op.borrow_mut().take();
                    if let Some(sender) = pending_sender.borrow_mut().take() {
                        let outcome = resolve_result(op, result, render_error.borrow_mut().take());
                        let _ = sender.try_send(outcome);
                    }
                });
            }

            let parent = main_window.gtk_window().ok();
            // Hold a strong ref until `done` fires so an async dialog outlives this closure.
            *active_op.borrow_mut() = Some(operation.clone());

            match operation.run(PrintOperationAction::PrintDialog, parent.as_ref()) {
                Ok(PrintOperationResult::InProgress) => {}
                Ok(result) => {
                    active_op.borrow_mut().take();
                    if let Some(sender) = pending_sender.borrow_mut().take() {
                        let outcome =
                            resolve_result(&operation, result, render_error.borrow_mut().take());
                        let _ = sender.try_send(outcome);
                    }
                }
                Err(error) => {
                    active_op.borrow_mut().take();
                    if let Some(sender) = pending_sender.borrow_mut().take() {
                        let _ = sender.try_send(Err(error.to_string()));
                    }
                }
            }
        })
        .map_err(|error| format!("could not open the print dialog: {error}"))?;

    receiver
        .recv()
        .await
        .ok_or_else(|| "print dialog closed before completing".to_string())?
}

fn resolve_result(
    op: &PrintOperation,
    result: PrintOperationResult,
    render_error: Option<String>,
) -> Result<PrintOutcome, String> {
    if let Some(error) = render_error {
        return Err(error);
    }

    match result {
        PrintOperationResult::Apply => Ok(PrintOutcome::Printed),
        PrintOperationResult::Cancel => Ok(PrintOutcome::Cancelled),
        PrintOperationResult::Error => Err(op
            .error()
            .map(|error| error.to_string())
            .unwrap_or_else(|| "printing failed".into())),
        _ => Ok(PrintOutcome::Cancelled),
    }
}

fn draw_page(job: &PrintJob, context: &gtk::PrintContext, page_nr: i32) -> Result<(), String> {
    let page_index =
        usize::try_from(page_nr).map_err(|_| format!("invalid print page {page_nr}"))?;
    let page_size = job
        .page_size(page_index)
        .ok_or_else(|| format!("print page {page_index} does not exist"))?;
    let cr = context
        .cairo_context()
        .ok_or_else(|| "GTK print context has no Cairo surface".to_string())?;

    // Prefer `PageSetup`'s printable page size in points so GTK's Page Setup
    // scale factor shrinks/enlarges the page instead of cancelling out.
    let (area_w, area_h) = context
        .page_setup()
        .map(|setup| {
            (
                setup.page_width(Unit::Points),
                setup.page_height(Unit::Points),
            )
        })
        .filter(|(w, h)| *w > 0.0 && *h > 0.0)
        .unwrap_or_else(|| (context.width(), context.height()));

    let placement = fit_page_to_area(
        f64::from(page_size.width_points),
        f64::from(page_size.height_points),
        area_w,
        area_h,
        true,
    );
    let (px_w, px_h) = print_bitmap_pixels(placement.width, placement.height, PRINT_TARGET_DPI);
    let bitmap = job.render_page(
        page_index,
        px_w,
        px_h,
        placement.rotate_90_cw,
        PrintPixelOrder::Bgra,
    )?;

    // Cairo `Rgb24` is native-endian `0xXXRRGGBB` (`[B, G, R, X]` on little-endian).
    #[cfg(target_endian = "big")]
    let bytes = {
        let mut bytes = bitmap.bytes;
        for pixel in bytes.as_chunks_mut::<4>().0 {
            pixel.reverse();
        }
        bytes
    };
    #[cfg(not(target_endian = "big"))]
    let bytes = bitmap.bytes;

    let width =
        i32::try_from(bitmap.width).map_err(|_| "print bitmap width overflow".to_string())?;
    let height =
        i32::try_from(bitmap.height).map_err(|_| "print bitmap height overflow".to_string())?;
    let stride = width
        .checked_mul(4)
        .ok_or_else(|| "print bitmap stride overflow".to_string())?;

    let surface = ImageSurface::create_for_data(bytes, Format::Rgb24, width, height, stride)
        .map_err(|error| format!("could not create Cairo print surface: {error}"))?;

    cr.save()
        .map_err(|error| format!("Cairo save failed: {error}"))?;
    cr.translate(placement.x, placement.y);
    cr.scale(
        placement.width / f64::from(bitmap.width),
        placement.height / f64::from(bitmap.height),
    );
    cr.set_source_surface(&surface, 0.0, 0.0)
        .map_err(|error| format!("Cairo source surface failed: {error}"))?;
    cr.source().set_filter(Filter::Best);
    cr.paint()
        .map_err(|error| format!("Cairo paint failed: {error}"))?;
    cr.restore()
        .map_err(|error| format!("Cairo restore failed: {error}"))?;

    Ok(())
}
