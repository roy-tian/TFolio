//! WebView2's own browser keys act on the interface page, not on a document:
//! Ctrl+P prints it, and its print preview's "Save as PDF" writes the pages on
//! screen to disk from msedgewebview2.exe, where a document-control agent that
//! governs TFolio does not reach. Editing and caret keys are not among them.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime, Webview,
};

/// Every webview as it is built, `main` and each window opened later alike.
#[cfg_attr(debug_assertions, allow(dead_code))]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("browser-keys")
        .on_webview_ready(|webview| disable(&webview))
        .build()
}

fn disable<R: Runtime>(webview: &Webview<R>) {
    // The page's own key handlers stay as the fallback where this fails.
    let _ = webview.with_webview(|platform| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows_core::Interface;

        // SAFETY: COM calls on the controller Tauri hands this closure, on the
        // thread that owns it.
        unsafe {
            let Ok(core) = platform.controller().CoreWebView2() else {
                return;
            };
            let Ok(settings) = core.Settings() else {
                return;
            };

            if let Ok(settings) = settings.cast::<ICoreWebView2Settings3>() {
                let _ = settings.SetAreBrowserAcceleratorKeysEnabled(false);
            }
        }
    });
}
