//! macOS native printing through AppKit's `NSPrintOperation` modal sheet and
//! CoreGraphics drawing of PDFium-rendered pages.

use std::{
    cell::{OnceCell, RefCell},
    ffi::c_void,
    ptr,
    sync::Arc,
};

use objc2::{
    define_class, msg_send, rc::Retained, sel, DefinedClass, MainThreadMarker, MainThreadOnly,
};
use objc2_app_kit::{
    NSGraphicsContext, NSPaperOrientation, NSPrintInfo, NSPrintOperation, NSPrintPanelOptions,
    NSPrintRenderingQuality, NSPrintingPaginationMode, NSView, NSWindow,
};
use objc2_core_foundation::{CFData, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGBitmapInfo, CGColorRenderingIntent, CGColorSpace, CGContext, CGDataProvider, CGImage,
    CGImageAlphaInfo, CGImageByteOrderInfo,
};
use objc2_foundation::{
    NSCopying, NSInteger, NSObject, NSObjectProtocol, NSPoint, NSRangePointer, NSRect, NSSize,
    NSString,
};
use tauri::WebviewWindow;
use tfolio_engine::{PrintJob, PrintPixelOrder};

use super::{
    fit_page_to_area, print_bitmap_pixels, PrintOutcome, PRINT_PREVIEW_DPI, PRINT_TARGET_DPI,
};

struct PrintViewIvars {
    job: Arc<PrintJob>,
    render_error: RefCell<Option<String>>,
}

define_class!(
    // SAFETY: `NSView` has no extra subclassing requirements beyond running on
    // the main thread, and `TFolioPrintView` does not implement `Drop`.
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[ivars = PrintViewIvars]
    struct TFolioPrintView;

    impl TFolioPrintView {
        // Non-flipped (bottom-left origin) matches CoreGraphics directly so
        // `CGContext::draw_image` paints bitmaps right-side up without a y-flip.
        #[unsafe(method(isFlipped))]
        fn is_flipped(&self) -> bool {
            false
        }

        #[unsafe(method(knowsPageRange:))]
        fn knows_page_range(&self, range: NSRangePointer) -> bool {
            let mtm = self.mtm();
            let paper = current_paper_size(mtm, self);
            self.sync_frame_to_paper(paper);

            // SAFETY: AppKit passes a valid pointer to an `NSRange` struct.
            if !range.is_null() {
                unsafe {
                    (*range).location = 1;
                    (*range).length = self.ivars().job.page_count();
                }
            }
            true
        }

        #[unsafe(method(rectForPage:))]
        fn rect_for_page(&self, page: NSInteger) -> NSRect {
            let mtm = self.mtm();
            let paper = current_paper_size(mtm, self);
            self.sync_frame_to_paper(paper);
            let index = (page - 1).max(0) as f64;
            NSRect::new(NSPoint::new(0.0, index * paper.height), paper)
        }

        #[unsafe(method(drawRect:))]
        fn draw_rect(&self, dirty_rect: NSRect) {
            let mtm = self.mtm();
            if let Err(error) = draw_print_rect(mtm, self, dirty_rect) {
                let mut slot = self.ivars().render_error.borrow_mut();
                if slot.is_none() {
                    *slot = Some(error);
                }
            }
        }
    }

    unsafe impl NSObjectProtocol for TFolioPrintView {}
);

impl TFolioPrintView {
    fn new(mtm: MainThreadMarker, job: Arc<PrintJob>, paper: NSSize) -> Retained<Self> {
        let count = job.page_count().max(1) as f64;
        let frame = NSRect::new(
            NSPoint::new(0.0, 0.0),
            NSSize::new(paper.width.max(1.0), paper.height.max(1.0) * count),
        );
        let this = Self::alloc(mtm).set_ivars(PrintViewIvars {
            job,
            render_error: RefCell::new(None),
        });
        // SAFETY: `initWithFrame:` is `NSView`'s designated initializer.
        unsafe { msg_send![super(this), initWithFrame: frame] }
    }

    /// Keeps the print view's bounds matched to the currently selected paper
    /// size and orientation so AppKit never clips pages when the user switches
    /// portrait/landscape or picks larger paper in the print sheet.
    fn sync_frame_to_paper(&self, paper: NSSize) {
        let count = self.ivars().job.page_count().max(1) as f64;
        let needed = NSSize::new(paper.width.max(1.0), paper.height.max(1.0) * count);
        let current = self.frame().size;
        if (current.width - needed.width).abs() > 0.5
            || (current.height - needed.height).abs() > 0.5
        {
            self.setFrameSize(needed);
        }
    }
}

struct PrintCompletion {
    sender: tauri::async_runtime::Sender<Result<PrintOutcome, String>>,
    view: Retained<TFolioPrintView>,
    _operation: Retained<NSPrintOperation>,
}

define_class!(
    // SAFETY: `NSObject` has no subclassing requirements and this singleton
    // delegate carries no ivars and never deallocates while a sheet runs.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = ()]
    struct TFolioPrintDelegate;

    impl TFolioPrintDelegate {
        #[unsafe(method(printOperationDidRun:success:contextInfo:))]
        fn print_operation_did_run(
            &self,
            _operation: &NSPrintOperation,
            success: bool,
            context_info: *mut c_void,
        ) {
            if context_info.is_null() {
                return;
            }

            // SAFETY: `context_info` was created via `Box::into_raw` below and
            // AppKit invokes this callback exactly once per modal operation.
            let PrintCompletion {
                sender,
                view,
                _operation,
            } = unsafe { *Box::from_raw(context_info.cast::<PrintCompletion>()) };
            let render_error = view.ivars().render_error.borrow_mut().take();
            // Release AppKit refs (and the view's `Arc<PrintJob>`) before waking
            // `print_pdf`, so `PrintJob::close` still runs off the main thread.
            drop(view);
            drop(_operation);
            let outcome = match render_error {
                Some(error) => Err(error),
                None if success => Ok(PrintOutcome::Printed),
                None => Ok(PrintOutcome::Cancelled),
            };
            let _ = sender.try_send(outcome);
        }
    }

    unsafe impl NSObjectProtocol for TFolioPrintDelegate {}
);

impl TFolioPrintDelegate {
    fn shared(mtm: MainThreadMarker) -> Retained<Self> {
        thread_local! {
            static DELEGATE: OnceCell<Retained<TFolioPrintDelegate>> = const { OnceCell::new() };
        }

        DELEGATE.with(|cell| {
            cell.get_or_init(|| {
                let this = Self::alloc(mtm).set_ivars(());
                // SAFETY: `init` is `NSObject`'s designated initializer.
                unsafe { msg_send![super(this), init] }
            })
            .clone()
        })
    }
}

fn current_paper_size(mtm: MainThreadMarker, view: &TFolioPrintView) -> NSSize {
    NSPrintOperation::currentOperation(mtm)
        .map(|op| op.printInfo().paperSize())
        .filter(|size| size.width > 0.0 && size.height > 0.0)
        .unwrap_or_else(|| {
            let frame = view.frame().size;
            if frame.width > 0.0 && frame.height > 0.0 {
                NSSize::new(
                    frame.width,
                    frame.height / view.ivars().job.page_count().max(1) as f64,
                )
            } else {
                NSSize::new(595.28, 841.89)
            }
        })
}

fn draw_print_rect(
    mtm: MainThreadMarker,
    view: &TFolioPrintView,
    dirty_rect: NSRect,
) -> Result<(), String> {
    let op = NSPrintOperation::currentOperation(mtm)
        .ok_or_else(|| "no active macOS print operation".to_string())?;
    let context = NSGraphicsContext::currentContext()
        .ok_or_else(|| "no active AppKit graphics context".to_string())?;
    let print_info = op.printInfo();
    let paper = print_info.paperSize();

    if paper.width <= 0.0 || paper.height <= 0.0 {
        return Err("printer reported empty paper dimensions".into());
    }

    let job = &view.ivars().job;
    let page_count = job.page_count();
    let current = op.currentPage();
    let page_index = if current >= 1 {
        ((current - 1) as usize).min(page_count.saturating_sub(1))
    } else {
        ((dirty_rect.origin.y / paper.height).floor().max(0.0) as usize)
            .min(page_count.saturating_sub(1))
    };

    let page_size = job
        .page_size(page_index)
        .ok_or_else(|| format!("print page {page_index} does not exist"))?;

    let page_y = page_index as f64 * paper.height;
    let imageable = print_info.imageablePageBounds();
    let (area_x, area_y, area_w, area_h) = if imageable.size.width > 1.0
        && imageable.size.height > 1.0
        && imageable.size.width <= paper.width + 1.0
        && imageable.size.height <= paper.height + 1.0
    {
        (
            imageable.origin.x,
            page_y + imageable.origin.y,
            imageable.size.width,
            imageable.size.height,
        )
    } else {
        (0.0, page_y, paper.width, paper.height)
    };

    let placement = fit_page_to_area(
        f64::from(page_size.width_points),
        f64::from(page_size.height_points),
        area_w,
        area_h,
        true,
    );
    let dpi = if op.preferredRenderingQuality() == NSPrintRenderingQuality::Responsive {
        PRINT_PREVIEW_DPI
    } else {
        PRINT_TARGET_DPI
    };
    let (px_w, px_h) = print_bitmap_pixels(placement.width, placement.height, dpi);
    let bitmap = job.render_page(
        page_index,
        px_w,
        px_h,
        placement.rotate_90_cw,
        PrintPixelOrder::Rgba,
    )?;

    let cf_data = CFData::from_bytes(&bitmap.bytes);
    let provider = CGDataProvider::with_cf_data(Some(&cf_data))
        .ok_or_else(|| "CoreGraphics could not wrap the rendered page bytes".to_string())?;
    let color_space = CGColorSpace::new_device_rgb()
        .ok_or_else(|| "CoreGraphics could not create an RGB color space".to_string())?;
    let bitmap_info =
        CGBitmapInfo(CGImageAlphaInfo::NoneSkipLast.0 | CGImageByteOrderInfo::OrderDefault.0);

    // SAFETY: `decode` is null (default decode array) and `provider` backs
    // `width * height * 4` bytes of 8-bit RGBA pixels.
    let cg_image = unsafe {
        CGImage::new(
            bitmap.width as usize,
            bitmap.height as usize,
            8,
            32,
            bitmap.width as usize * 4,
            Some(&color_space),
            bitmap_info,
            Some(&provider),
            ptr::null(),
            true,
            CGColorRenderingIntent::RenderingIntentDefault,
        )
    }
    .ok_or_else(|| "CoreGraphics could not build a print image".to_string())?;

    let cg_context = context.CGContext();
    let dest = CGRect::new(
        CGPoint::new(area_x + placement.x, area_y + placement.y),
        CGSize::new(placement.width, placement.height),
    );
    CGContext::draw_image(Some(&cg_context), dest, Some(&cg_image));

    Ok(())
}

pub(super) async fn print_job(
    window: &WebviewWindow,
    job: Arc<PrintJob>,
    job_title: String,
) -> Result<PrintOutcome, String> {
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let main_window = window.clone();

    window
        .run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                let _ = sender.try_send(Err("print sheet must open on the main thread".into()));
                return;
            };

            // AppKit raises `NSPrintOperationExistsException` if a second
            // `NSPrintOperation` is constructed while one is already active.
            if NSPrintOperation::currentOperation(mtm).is_some() {
                let _ = sender.try_send(Ok(PrintOutcome::Busy));
                return;
            }

            let native_window = match main_window.ns_window() {
                Ok(ptr) => ptr,
                Err(error) => {
                    let _ = sender.try_send(Err(error.to_string()));
                    return;
                }
            };
            // SAFETY: `ns_window` belongs to this live window and we are on AppKit's main thread.
            let ns_window = unsafe { &*native_window.cast::<NSWindow>() };

            let print_info = NSPrintInfo::sharedPrintInfo().copy();
            // Zero Cocoa's default 1-inch text margins; `draw_print_rect` fits
            // directly into the printer's hardware `imageablePageBounds`.
            print_info.setLeftMargin(0.0);
            print_info.setRightMargin(0.0);
            print_info.setTopMargin(0.0);
            print_info.setBottomMargin(0.0);
            print_info.setHorizontallyCentered(true);
            print_info.setVerticallyCentered(true);
            print_info.setHorizontalPagination(NSPrintingPaginationMode::Fit);
            print_info.setVerticalPagination(NSPrintingPaginationMode::Automatic);

            if let Some(first) = job.page_size(0) {
                print_info.setOrientation(if first.width_points > first.height_points {
                    NSPaperOrientation::Landscape
                } else {
                    NSPaperOrientation::Portrait
                });
            }

            let paper = print_info.paperSize();
            let view = TFolioPrintView::new(mtm, job, paper);
            let operation = NSPrintOperation::printOperationWithView_printInfo(&view, &print_info);
            operation.setJobTitle(Some(&NSString::from_str(&job_title)));
            operation.setShowsPrintPanel(true);
            operation.setShowsProgressPanel(true);

            let panel = operation.printPanel();
            panel.setOptions(
                panel.options()
                    | NSPrintPanelOptions::ShowsCopies
                    | NSPrintPanelOptions::ShowsPageRange
                    | NSPrintPanelOptions::ShowsPaperSize
                    | NSPrintPanelOptions::ShowsOrientation
                    | NSPrintPanelOptions::ShowsScaling
                    | NSPrintPanelOptions::ShowsPreview,
            );

            let delegate = TFolioPrintDelegate::shared(mtm);
            let completion = Box::into_raw(Box::new(PrintCompletion {
                sender,
                view,
                _operation: operation.clone(),
            }))
            .cast::<c_void>();

            // SAFETY: `delegate` is retained for the process lifetime, the
            // selector matches `TFolioPrintDelegate`'s method signature, and
            // `completion` is reclaimed once in `print_operation_did_run`.
            unsafe {
                operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                    ns_window,
                    Some(delegate.as_ref()),
                    Some(sel!(printOperationDidRun:success:contextInfo:)),
                    completion,
                );
            }
        })
        .map_err(|error| format!("could not open the print sheet: {error}"))?;

    receiver
        .recv()
        .await
        .ok_or_else(|| "print sheet closed before completing".to_string())?
}
