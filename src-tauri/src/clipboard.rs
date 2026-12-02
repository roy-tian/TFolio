//! Plain-text clipboard writes from this process rather than the WebView's.
//! macOS: a click in a native context menu lands outside WebKit's gesture.
//! Windows: WebView2 writes from msedgewebview2.exe, beyond the reach of a
//! document-control agent's copy block on TFolio itself.

use tauri::WebviewWindow;

/// `false` when the write did not land; the frontend says so rather than
/// trying the WebView, which would carry a refused copy past the agent.
#[tauri::command]
pub async fn write_clipboard_text(window: WebviewWindow, text: String) -> Result<bool, String> {
    if text.is_empty() {
        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        window
            .run_on_main_thread(move || {
                use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
                use objc2_foundation::NSString;

                let pasteboard = NSPasteboard::generalPasteboard();
                pasteboard.clearContents();
                let ns_text = NSString::from_str(&text);
                // SAFETY: `NSPasteboardTypeString` is AppKit's static UTType constant.
                let ok = pasteboard.setString_forType(&ns_text, unsafe { NSPasteboardTypeString });
                let _ = sender.try_send(ok);
            })
            .map_err(|error| error.to_string())?;

        receiver
            .recv()
            .await
            .ok_or_else(|| "window closed before clipboard write completed".to_string())
    }

    #[cfg(target_os = "windows")]
    {
        let ticket = windows_clipboard::ticket();
        // A raw pointer is not `Send`; the window outlives the write regardless.
        let owner = window.hwnd().map_err(|error| error.to_string())?.0 as isize;

        tauri::async_runtime::spawn_blocking(move || windows_clipboard::write(owner, ticket, &text))
            .await
            .map_err(|error| error.to_string())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, text);
        Ok(false)
    }
}

#[cfg(target_os = "windows")]
mod windows_clipboard {
    use std::{
        sync::{
            atomic::{AtomicU64, Ordering},
            Mutex, PoisonError,
        },
        thread,
        time::Duration,
    };

    use windows_sys::Win32::{
        Foundation::{GlobalFree, HGLOBAL, HWND},
        System::{
            DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
            Ole::CF_UNICODETEXT,
        },
    };

    /// Another program holding the clipboard open usually lets go within
    /// milliseconds; past this the reader is told instead.
    const OPEN_ATTEMPTS: u32 = 10;
    const OPEN_RETRY: Duration = Duration::from_millis(20);

    static ISSUED: AtomicU64 = AtomicU64::new(0);
    /// The newest copy written: an older one still waiting on a busy clipboard
    /// must not land over it.
    static WRITTEN: Mutex<u64> = Mutex::new(0);

    pub(super) fn ticket() -> u64 {
        ISSUED.fetch_add(1, Ordering::Relaxed) + 1
    }

    struct Opened;

    impl Drop for Opened {
        fn drop(&mut self) {
            // SAFETY: this guard exists only while this thread holds the clipboard open.
            unsafe { CloseClipboard() };
        }
    }

    /// CF_UNICODETEXT ends at its first NUL, and Windows programs read lines
    /// by CRLF, which the WebView's own writes add too.
    fn wide_text(text: &str) -> Vec<u16> {
        const CR: u16 = b'\r' as u16;
        const LF: u16 = b'\n' as u16;

        let mut wide = Vec::with_capacity(text.len() + 1);
        let mut previous = 0;

        for unit in text.encode_utf16() {
            if unit == LF && previous != CR {
                wide.push(CR);
            }

            if unit != 0 {
                wide.push(unit);
            }

            previous = unit;
        }

        wide.push(0);
        wide
    }

    /// Filled before the clipboard opens, so a failure here leaves the
    /// reader's clipboard as it was.
    fn global_text(wide: &[u16]) -> Option<HGLOBAL> {
        // SAFETY: the block is sized for `wide` and written only while locked.
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, std::mem::size_of_val(wide));

            if memory.is_null() {
                return None;
            }

            let target = GlobalLock(memory).cast::<u16>();

            if target.is_null() {
                GlobalFree(memory);
                return None;
            }

            std::ptr::copy_nonoverlapping(wide.as_ptr(), target, wide.len());
            GlobalUnlock(memory);

            Some(memory)
        }
    }

    pub(super) fn write(owner: isize, ticket: u64, text: &str) -> bool {
        let mut written = WRITTEN.lock().unwrap_or_else(PoisonError::into_inner);

        if *written > ticket {
            return true;
        }

        let wide = wide_text(text);

        let Some(memory) = global_text(&wide) else {
            return false;
        };

        // SAFETY: Win32 clipboard calls with an owner window that exists for
        // the call; the global block is handed to the clipboard, which owns it
        // once `SetClipboardData` succeeds.
        unsafe {
            let mut opened = None;

            for attempt in 0..OPEN_ATTEMPTS {
                // Without an owner, `EmptyClipboard` leaves none and
                // `SetClipboardData` fails.
                if OpenClipboard(owner as HWND) != 0 {
                    opened = Some(Opened);
                    break;
                }

                if attempt + 1 < OPEN_ATTEMPTS {
                    thread::sleep(OPEN_RETRY);
                }
            }

            let Some(_opened) = opened else {
                GlobalFree(memory);
                return false;
            };

            if EmptyClipboard() == 0
                || SetClipboardData(u32::from(CF_UNICODETEXT), memory).is_null()
            {
                GlobalFree(memory);
                return false;
            }
        }

        *written = ticket;
        true
    }
}
