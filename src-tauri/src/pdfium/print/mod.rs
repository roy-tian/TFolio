//! Native OS printing: each platform opens its own system print dialog and
//! draws pages directly from an immutable PDFium snapshot inside this process,
//! never touching the WebView's print pipeline.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

use std::sync::Arc;

use serde::Serialize;
use tauri::{State, WebviewWindow};
use tfolio_engine::MAX_PRINT_RENDER_DIMENSION;

use crate::windows::DocumentOwners;

use super::PdfiumState;

/// Target raster resolution for platforms that paint bitmaps into a native
/// print graphics context (macOS CoreGraphics, Linux Cairo, and Windows pages
/// carrying form widgets that `FPDF_RenderPage` omits).
pub(super) const PRINT_TARGET_DPI: f64 = 300.0;

/// Lower preview resolution used while macOS's print sheet interactively scrubs
/// pages (`NSPrintRenderingQualityResponsive`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) const PRINT_PREVIEW_DPI: f64 = 150.0;

/// Guards against malformed printer ranges or copy counts expanding into an
/// unbounded page sequence.
const MAX_EXPANDED_PRINT_PAGES: usize = 100_000;
const MAX_JOB_TITLE_CHARS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PrintOutcome {
    Printed,
    Cancelled,
    Busy,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct PagePlacement {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub rotate_90_cw: bool,
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PrintPageSelection {
    All,
    Current(usize),
    Ranges(Vec<(u32, u32)>),
}

/// Fits a PDF page `(page_width, page_height)` into `(area_width, area_height)`
/// preserving aspect ratio and centering it. When `auto_rotate` is true, turns
/// the page 90 degrees clockwise if that improves the fit by more than 1%.
pub(super) fn fit_page_to_area(
    page_width: f64,
    page_height: f64,
    area_width: f64,
    area_height: f64,
    auto_rotate: bool,
) -> PagePlacement {
    if !page_width.is_finite()
        || !page_height.is_finite()
        || !area_width.is_finite()
        || !area_height.is_finite()
        || page_width <= 0.0
        || page_height <= 0.0
        || area_width <= 0.0
        || area_height <= 0.0
    {
        return PagePlacement {
            x: 0.0,
            y: 0.0,
            width: area_width.max(1.0),
            height: area_height.max(1.0),
            rotate_90_cw: false,
        };
    }

    let normal_scale = (area_width / page_width).min(area_height / page_height);
    let rotated_scale = (area_width / page_height).min(area_height / page_width);
    let rotate_90_cw = auto_rotate && rotated_scale > normal_scale * 1.01;
    let (src_w, src_h, scale) = if rotate_90_cw {
        (page_height, page_width, rotated_scale)
    } else {
        (page_width, page_height, normal_scale)
    };

    let width = (src_w * scale).min(area_width);
    let height = (src_h * scale).min(area_height);
    let x = (area_width - width) * 0.5;
    let y = (area_height - height) * 0.5;

    PagePlacement {
        x,
        y,
        width,
        height,
        rotate_90_cw,
    }
}

/// Pixel dimensions for a printed page drawn at `(width_points, height_points)`
/// at `dpi`, scaled down proportionally when either side would exceed the
/// engine's print bitmap ceiling.
pub(super) fn print_bitmap_pixels(width_points: f64, height_points: f64, dpi: f64) -> (i32, i32) {
    let raw_w = (width_points * dpi / 72.0).max(1.0);
    let raw_h = (height_points * dpi / 72.0).max(1.0);
    let cap = MAX_PRINT_RENDER_DIMENSION as f64;
    let limit_scale = (cap / raw_w).min(cap / raw_h).min(1.0);
    let width = (raw_w * limit_scale).round() as i32;
    let height = (raw_h * limit_scale).round() as i32;

    (
        width.clamp(1, MAX_PRINT_RENDER_DIMENSION),
        height.clamp(1, MAX_PRINT_RENDER_DIMENSION),
    )
}

/// Reverses row order in-place so a top-down 32-bit BGRA bitmap becomes a
/// bottom-up DIB (`biHeight > 0`), which every Windows printer driver accepts.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(super) fn flip_rows_bottom_up(bytes: &mut [u8], width: usize, height: usize) {
    let Some(row_bytes) = width.checked_mul(4) else {
        return;
    };
    let Some(total_bytes) = row_bytes.checked_mul(height) else {
        return;
    };
    if row_bytes == 0 || height < 2 || bytes.len() < total_bytes {
        return;
    }

    for top in 0..(height / 2) {
        let bottom = height - 1 - top;
        let (head, tail) = bytes.split_at_mut(bottom * row_bytes);
        head[top * row_bytes..(top + 1) * row_bytes].swap_with_slice(&mut tail[..row_bytes]);
    }
}

/// Strips control characters and NULs from the print queue title so Win32
/// wide strings, CUPS job names, and AppKit job titles always stay well-formed.
pub(super) fn sanitize_job_title(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let trimmed = cleaned.trim();

    if trimmed.is_empty() {
        "Document".into()
    } else {
        trimmed.chars().take(MAX_JOB_TITLE_CHARS).collect()
    }
}

/// Converts a 1-based page number from the frontend into a valid 0-based page
/// index in `0..page_count`.
pub(super) fn clamp_current_page(current_page: i32, page_count: usize) -> usize {
    if page_count == 0 || current_page <= 1 {
        0
    } else {
        ((current_page - 1) as usize).min(page_count - 1)
    }
}

/// Expands a Windows print dialog's page selection and copy settings into the
/// exact sequence of 0-based page indices to spool.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(super) fn expand_print_pages(
    selection: PrintPageSelection,
    page_count: usize,
    copies: u32,
    collate: bool,
) -> Vec<usize> {
    if page_count == 0 {
        return Vec::new();
    }

    let base: Vec<usize> = match selection {
        PrintPageSelection::All => (0..page_count).collect(),
        PrintPageSelection::Current(index) => vec![index.min(page_count - 1)],
        PrintPageSelection::Ranges(ranges) => {
            let max_page = page_count as u32;
            let mut pages = Vec::new();

            for (from, to) in ranges {
                let start = from.clamp(1, max_page);
                let end = to.clamp(1, max_page);

                if start <= end {
                    for page in start..=end {
                        pages.push((page - 1) as usize);
                        if pages.len() >= MAX_EXPANDED_PRINT_PAGES {
                            break;
                        }
                    }
                } else {
                    for page in (end..=start).rev() {
                        pages.push((page - 1) as usize);
                        if pages.len() >= MAX_EXPANDED_PRINT_PAGES {
                            break;
                        }
                    }
                }

                if pages.len() >= MAX_EXPANDED_PRINT_PAGES {
                    break;
                }
            }

            if pages.is_empty() {
                (0..page_count).collect()
            } else {
                pages
            }
        }
    };

    let copies = copies.max(1) as usize;
    if copies == 1 {
        return base;
    }

    let total = base
        .len()
        .saturating_mul(copies)
        .min(MAX_EXPANDED_PRINT_PAGES);
    let mut expanded = Vec::with_capacity(total);

    if collate {
        'outer: for _ in 0..copies {
            for &page in &base {
                expanded.push(page);
                if expanded.len() >= total {
                    break 'outer;
                }
            }
        }
    } else {
        'outer: for &page in &base {
            for _ in 0..copies {
                expanded.push(page);
                if expanded.len() >= total {
                    break 'outer;
                }
            }
        }
    }

    expanded
}

/// Snapshots this window's document (including any automatic blank padding
/// sheets), opens the OS native print dialog parented to `window`, and spools
/// the selected pages through native OS printing APIs.
#[tauri::command]
pub async fn print_pdf(
    document_id: u64,
    job_title: String,
    current_page: i32,
    state: State<'_, PdfiumState>,
    owners: State<'_, DocumentOwners>,
    window: WebviewWindow,
) -> Result<PrintOutcome, String> {
    if !owners.owns(document_id, window.label()) {
        return Err("this window does not hold that document".into());
    }

    let Some(_guard) = state.acquire_print_dialog(window.label()) else {
        return Ok(PrintOutcome::Busy);
    };

    let engine = Arc::clone(&state.engine);
    let job = Arc::new(
        tauri::async_runtime::spawn_blocking(move || engine.create_print_job(document_id))
            .await
            .map_err(|error| format!("PDFium print snapshot task failed: {error}"))??,
    );

    let title = sanitize_job_title(&job_title);
    let current_index = clamp_current_page(current_page, job.page_count());

    let result = {
        #[cfg(target_os = "linux")]
        {
            linux::print_job(&window, Arc::clone(&job), title, current_index).await
        }

        #[cfg(target_os = "macos")]
        {
            macos::print_job(&window, Arc::clone(&job), title).await
        }

        #[cfg(target_os = "windows")]
        {
            windows::print_job(&window, Arc::clone(&job), title, current_index).await
        }

        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            let _ = (title, current_index);
            Err("native printing is not supported on this platform".into())
        }
    };

    // Release the PDFium snapshot off the UI thread so dropping never blocks it.
    let _ = tauri::async_runtime::spawn_blocking(move || job.close()).await;

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_page_centers_and_auto_rotates_landscape_onto_portrait() {
        // Portrait A4 onto portrait A4 printable area: stays upright.
        let portrait = fit_page_to_area(595.0, 842.0, 571.0, 818.0, true);
        assert!(!portrait.rotate_90_cw);
        assert!((portrait.width - 571.0).abs() < 1.0);
        assert!((portrait.x).abs() < 1.0);
        assert!(portrait.y >= 0.0);

        // Landscape A4 onto portrait A4 printable area: rotates 90 CW to fill.
        let landscape = fit_page_to_area(842.0, 595.0, 571.0, 818.0, true);
        assert!(landscape.rotate_90_cw);
        assert!((landscape.width - 571.0).abs() < 1.0);
        assert!((landscape.height - 808.0).abs() < 2.0);
    }

    #[test]
    fn fit_page_does_not_rotate_nearly_square_pages() {
        let placement = fit_page_to_area(501.0, 500.0, 500.0, 501.0, true);
        assert!(!placement.rotate_90_cw);
    }

    #[test]
    fn print_bitmap_pixels_respects_ceiling_and_aspect_ratio() {
        // A4 at 300 dpi fits cleanly under the cap.
        let (w, h) = print_bitmap_pixels(595.28, 841.89, 300.0);
        assert_eq!((w, h), (2480, 3508));

        // Poster page scales down proportionally without exceeding the ceiling.
        let (pw, ph) = print_bitmap_pixels(2384.0, 3370.0, 300.0);
        assert_eq!(ph, MAX_PRINT_RENDER_DIMENSION);
        assert!(pw < ph);
        assert!(((pw as f64 / ph as f64) - (2384.0 / 3370.0)).abs() < 0.01);
    }

    #[test]
    fn sanitize_job_title_strips_control_chars_and_defaults_empty() {
        assert_eq!(sanitize_job_title("report\0\n.pdf"), "report  .pdf");
        assert_eq!(sanitize_job_title("   \t\r\n  "), "Document");
        assert_eq!(sanitize_job_title(&"a".repeat(300)).len(), 200);
    }

    #[test]
    fn expand_print_pages_handles_ranges_reverse_copies_and_collation() {
        assert_eq!(
            expand_print_pages(PrintPageSelection::All, 3, 2, true),
            vec![0, 1, 2, 0, 1, 2]
        );
        assert_eq!(
            expand_print_pages(PrintPageSelection::All, 3, 2, false),
            vec![0, 0, 1, 1, 2, 2]
        );
        assert_eq!(
            expand_print_pages(PrintPageSelection::Current(2), 5, 2, true),
            vec![2, 2]
        );
        assert_eq!(
            expand_print_pages(PrintPageSelection::Ranges(vec![(2, 3), (5, 4)]), 5, 1, true),
            vec![1, 2, 4, 3]
        );
    }

    #[test]
    fn flip_rows_bottom_up_reverses_scanlines_in_place() {
        let mut odd = vec![
            1, 2, 3, 4, // row 0
            5, 6, 7, 8, // row 1
            9, 10, 11, 12, // row 2
        ];
        flip_rows_bottom_up(&mut odd, 1, 3);
        assert_eq!(odd, vec![9, 10, 11, 12, 5, 6, 7, 8, 1, 2, 3, 4]);

        let mut even = vec![
            1, 0, 0, 0, 2, 0, 0, 0, // row 0
            3, 0, 0, 0, 4, 0, 0, 0, // row 1
        ];
        flip_rows_bottom_up(&mut even, 2, 2);
        assert_eq!(even, vec![3, 0, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]);
    }
}
