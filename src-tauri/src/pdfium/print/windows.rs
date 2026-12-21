//! Windows native printing through Win32's `PrintDlgExW`, GDI spooling, and
//! PDFium's vector `FPDF_RenderPage` inside the TFolio process.

use std::{mem::size_of, ptr, sync::Arc};

use tauri::WebviewWindow;
use tfolio_engine::{PrintJob, PrintPixelOrder};
use windows_sys::Win32::{
    Foundation::{
        GetLastError, GlobalFree, ERROR_CANCELLED, HGLOBAL, HWND, RPC_E_CHANGED_MODE, S_FALSE, S_OK,
    },
    Graphics::Gdi::{
        DeleteDC, GetDeviceCaps, RestoreDC, SaveDC, SetBrushOrgEx, SetGraphicsMode,
        SetStretchBltMode, StretchDIBits, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        GM_ADVANCED, HALFTONE, HDC, HORZRES, LOGPIXELSX, LOGPIXELSY, SRCCOPY, VERTRES,
    },
    Storage::Xps::{AbortDoc, EndDoc, EndPage, StartDocW, StartPage, DOCINFOW},
    System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
    UI::Controls::Dialogs::{
        PrintDlgExW, PD_COLLATE, PD_CURRENTPAGE, PD_HIDEPRINTTOFILE, PD_NOSELECTION, PD_PAGENUMS,
        PD_RESULT_PRINT, PD_RETURNDC, PD_USEDEVMODECOPIESANDCOLLATE, PRINTDLGEXW, PRINTPAGERANGE,
        START_PAGE_GENERAL,
    },
};

use super::{
    expand_print_pages, fit_page_to_area, flip_rows_bottom_up, print_bitmap_pixels, PagePlacement,
    PrintOutcome, PrintPageSelection, PRINT_TARGET_DPI,
};

const MAX_DIALOG_PAGE_RANGES: usize = 16;

struct ComApartment {
    uninitialize: bool,
}

impl ComApartment {
    fn enter() -> Result<Self, String> {
        // SAFETY: called once on a dedicated OS thread owned by this print job.
        let hr = unsafe { CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self { uninitialize: true })
        } else if hr == RPC_E_CHANGED_MODE {
            Ok(Self {
                uninitialize: false,
            })
        } else {
            Err(format!("COM initialization failed (0x{:08x})", hr as u32))
        }
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        if self.uninitialize {
            // SAFETY: pairs with the successful `CoInitializeEx` on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

struct OwnedGlobal(HGLOBAL);

impl Drop for OwnedGlobal {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `hDevMode` / `hDevNames` allocated by `PrintDlgExW` belong to the caller.
            unsafe { GlobalFree(self.0) };
        }
    }
}

struct OwnedDc(HDC);

impl Drop for OwnedDc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: printer DC created by `PrintDlgExW` (`PD_RETURNDC`).
            unsafe { DeleteDC(self.0) };
        }
    }
}

fn wide_null_terminated(text: &str) -> Vec<u16> {
    let mut wide: Vec<u16> = text.encode_utf16().filter(|&unit| unit != 0).collect();
    wide.push(0);
    wide
}

pub(super) async fn print_job(
    window: &WebviewWindow,
    job: Arc<PrintJob>,
    job_title: String,
    current_page: usize,
) -> Result<PrintOutcome, String> {
    let owner = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
    let (sender, mut receiver) = tauri::async_runtime::channel(1);

    // Run on a dedicated thread rather than Tokio's blocking pool so COM STA
    // initialization never collides with another task's COM mode and an open
    // print dialog never holds a pool worker.
    std::thread::Builder::new()
        .name("tfolio-print".into())
        .spawn(move || {
            let outcome = run_windows_print(owner, &job, &job_title, current_page);
            let _ = sender.try_send(outcome);
        })
        .map_err(|error| format!("could not start print thread: {error}"))?;

    receiver
        .recv()
        .await
        .ok_or_else(|| "print dialog ended unexpectedly".to_string())?
}

fn run_windows_print(
    owner: isize,
    job: &PrintJob,
    job_title: &str,
    current_page: usize,
) -> Result<PrintOutcome, String> {
    let page_count = job.page_count();
    if page_count == 0 {
        return Err("the document has no pages to print".into());
    }

    let _com = ComApartment::enter()?;
    let max_page = u32::try_from(page_count).unwrap_or(u32::MAX);
    let mut page_ranges = [PRINTPAGERANGE {
        nFromPage: 1,
        nToPage: max_page,
    }; MAX_DIALOG_PAGE_RANGES];

    let mut dialog = PRINTDLGEXW {
        lStructSize: size_of::<PRINTDLGEXW>() as u32,
        hwndOwner: owner as HWND,
        Flags: PD_RETURNDC | PD_NOSELECTION | PD_HIDEPRINTTOFILE | PD_USEDEVMODECOPIESANDCOLLATE,
        nPageRanges: 1,
        nMaxPageRanges: MAX_DIALOG_PAGE_RANGES as u32,
        lpPageRanges: page_ranges.as_mut_ptr(),
        nMinPage: 1,
        nMaxPage: max_page,
        nCopies: 1,
        nStartPage: START_PAGE_GENERAL,
        ..Default::default()
    };

    // SAFETY: `dialog` is properly sized, `hwndOwner` is a valid top-level
    // HWND, `lpPageRanges` points to `nMaxPageRanges` entries, and COM STA is
    // initialized on this thread.
    let hr = unsafe { PrintDlgExW(&mut dialog) };

    // Always free handles returned by `PrintDlgExW`, regardless of outcome.
    let _dev_mode = OwnedGlobal(dialog.hDevMode);
    let _dev_names = OwnedGlobal(dialog.hDevNames);
    let dc = OwnedDc(dialog.hDC);

    if hr < 0 {
        return Err(format!("PrintDlgExW failed (0x{:08x})", hr as u32));
    }

    if dialog.dwResultAction != PD_RESULT_PRINT {
        return Ok(PrintOutcome::Cancelled);
    }

    if dc.0.is_null() {
        return Err("printer did not return a device context".into());
    }

    let selection = if (dialog.Flags & PD_CURRENTPAGE) != 0 {
        PrintPageSelection::Current(current_page)
    } else if (dialog.Flags & PD_PAGENUMS) != 0 {
        let count = (dialog.nPageRanges as usize).min(MAX_DIALOG_PAGE_RANGES);
        let ranges = page_ranges[..count]
            .iter()
            .map(|range| (range.nFromPage, range.nToPage))
            .collect();
        PrintPageSelection::Ranges(ranges)
    } else {
        PrintPageSelection::All
    };

    // With `PD_USEDEVMODECOPIESANDCOLLATE`, drivers that handle copies set
    // `dialog.nCopies = 1`; otherwise `dialog.nCopies` carries the count to loop.
    let copies = dialog.nCopies.max(1);
    let collate = (dialog.Flags & PD_COLLATE) != 0;
    let pages = expand_print_pages(selection, page_count, copies, collate);

    spool_to_dc(dc.0, job, job_title, &pages)
}

fn spool_to_dc(
    hdc: HDC,
    job: &PrintJob,
    job_title: &str,
    pages: &[usize],
) -> Result<PrintOutcome, String> {
    let wide_title = wide_null_terminated(job_title);
    let doc_info = DOCINFOW {
        cbSize: size_of::<DOCINFOW>() as i32,
        lpszDocName: wide_title.as_ptr(),
        ..Default::default()
    };

    // SAFETY: `hdc` is a valid printer DC and `wide_title` lives past `StartDocW`.
    let started = unsafe { StartDocW(hdc, &doc_info) };
    if started <= 0 {
        // Cancelling "Microsoft Print to PDF"'s Save dialog surfaces here as `ERROR_CANCELLED`.
        if unsafe { GetLastError() } == ERROR_CANCELLED {
            return Ok(PrintOutcome::Cancelled);
        }
        return Err("could not start the Windows print job".into());
    }

    // SAFETY: `GetDeviceCaps` queries metrics on the live printer DC.
    let (area_w_px, area_h_px, dpi_x, dpi_y) = unsafe {
        let w = GetDeviceCaps(hdc, HORZRES as i32);
        let h = GetDeviceCaps(hdc, VERTRES as i32);
        let dx = GetDeviceCaps(hdc, LOGPIXELSX as i32);
        let dy = GetDeviceCaps(hdc, LOGPIXELSY as i32);
        (
            f64::from(w.max(1)),
            f64::from(h.max(1)),
            f64::from(if dx > 0 { dx } else { 300 }),
            f64::from(if dy > 0 { dy } else { 300 }),
        )
    };
    let area_w_pt = area_w_px * 72.0 / dpi_x;
    let area_h_pt = area_h_px * 72.0 / dpi_y;

    for &page_index in pages {
        let Some(page_size) = job.page_size(page_index) else {
            continue;
        };

        let placement = fit_page_to_area(
            f64::from(page_size.width_points),
            f64::from(page_size.height_points),
            area_w_pt,
            area_h_pt,
            true,
        );
        let start_x = (placement.x * dpi_x / 72.0).round() as i32;
        let start_y = (placement.y * dpi_y / 72.0).round() as i32;
        let size_x = (placement.width * dpi_x / 72.0).round().max(1.0) as i32;
        let size_y = (placement.height * dpi_y / 72.0).round().max(1.0) as i32;

        // SAFETY: balanced `StartPage` / `EndPage` (or `AbortDoc` on error) on `hdc`.
        if unsafe { StartPage(hdc) } <= 0 {
            unsafe { AbortDoc(hdc) };
            return Err("printer rejected the next page".into());
        }

        let saved = unsafe { SaveDC(hdc) };
        unsafe { SetGraphicsMode(hdc, GM_ADVANCED) };

        let dest = DeviceRect {
            x: start_x,
            y: start_y,
            width: size_x,
            height: size_y,
        };
        let rendered = match job.page_has_widgets(page_index) {
            // `FPDF_RenderPage` omits interactive form widgets (AcroForm fields
            // and signature seals); rasterize those pages through `FPDF_FFLDraw`
            // and blit as a bottom-up DIB so printed forms match the viewer.
            Ok(true) => blit_page_to_dc(
                hdc,
                job,
                page_index,
                placement,
                dpi_x.max(dpi_y).clamp(72.0, PRINT_TARGET_DPI),
                dest,
            ),
            Ok(false) => unsafe {
                job.render_page_to_hdc(
                    page_index,
                    hdc as isize,
                    dest.x,
                    dest.y,
                    dest.width,
                    dest.height,
                    placement.rotate_90_cw,
                )
            },
            Err(error) => Err(error),
        };

        if saved != 0 {
            unsafe { RestoreDC(hdc, saved) };
        }

        if let Err(error) = rendered {
            unsafe { AbortDoc(hdc) };
            return Err(error);
        }

        if unsafe { EndPage(hdc) } <= 0 {
            unsafe { AbortDoc(hdc) };
            return Err("printer could not finish a page".into());
        }
    }

    // SAFETY: every page succeeded; close the GDI print document.
    if unsafe { EndDoc(hdc) } <= 0 {
        if unsafe { GetLastError() } == ERROR_CANCELLED {
            return Ok(PrintOutcome::Cancelled);
        }
        return Err("could not finish the Windows print job".into());
    }

    Ok(PrintOutcome::Printed)
}

#[derive(Clone, Copy)]
struct DeviceRect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

fn blit_page_to_dc(
    hdc: HDC,
    job: &PrintJob,
    page_index: usize,
    placement: PagePlacement,
    dpi: f64,
    dest: DeviceRect,
) -> Result<(), String> {
    let (px_w, px_h) = print_bitmap_pixels(placement.width, placement.height, dpi);
    let mut bitmap = job.render_page(
        page_index,
        px_w,
        px_h,
        placement.rotate_90_cw,
        PrintPixelOrder::Bgra,
    )?;
    let src_w =
        i32::try_from(bitmap.width).map_err(|_| "print bitmap width overflow".to_string())?;
    let src_h =
        i32::try_from(bitmap.height).map_err(|_| "print bitmap height overflow".to_string())?;

    flip_rows_bottom_up(
        &mut bitmap.bytes,
        bitmap.width as usize,
        bitmap.height as usize,
    );

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: src_w,
            biHeight: src_h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        },
        ..Default::default()
    };

    // SAFETY: `hdc` is an active printer DC inside `StartPage`/`EndPage` and
    // `bitmap.bytes` holds `src_w * src_h * 4` tightly packed BGRA bytes.
    let copied = unsafe {
        SetStretchBltMode(hdc, HALFTONE);
        SetBrushOrgEx(hdc, 0, 0, ptr::null_mut());
        StretchDIBits(
            hdc,
            dest.x,
            dest.y,
            dest.width,
            dest.height,
            0,
            0,
            src_w,
            src_h,
            bitmap.bytes.as_ptr().cast(),
            &bmi,
            DIB_RGB_COLORS,
            SRCCOPY,
        )
    };

    if copied <= 0 {
        return Err("printer rejected the rendered page image".into());
    }

    Ok(())
}
