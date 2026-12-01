//! WebView2's loader takes browser arguments, a runtime and a profile from
//! `WEBVIEW2_*` variables and from `--edge-webview-switches` on the host's own
//! command line, all the reader's to set. A remote debugging port there lets
//! any process drive the page, and through it every command, taking decrypted
//! text and pages past a document-control agent that governs tfolio.exe alone;
//! another runtime runs code of the reader's choosing on them. The policy keys
//! under `Software\Policies` stay honoured: only administrators write them.

use std::ffi::OsStr;

/// Before the first window: the loader reads the environment and the command
/// line as it builds one.
#[cfg_attr(any(debug_assertions, not(target_os = "windows")), allow(dead_code))]
pub fn refuse() {
    for (name, _) in std::env::vars_os() {
        if is_override_variable(&name) {
            std::env::remove_var(name);
        }
    }

    // The process's name too: a launcher sets it to any text it likes.
    if std::env::args_os().any(|argument| carries_switches(&argument)) {
        std::process::exit(2);
    }
}

/// Windows matches variable names in any case.
fn is_override_variable(name: &OsStr) -> bool {
    name.to_string_lossy()
        .to_ascii_uppercase()
        .starts_with("WEBVIEW2_")
}

/// Anywhere in an argument, in any case and behind any prefix: the loader's own
/// parsing is undocumented, and Chromium's takes `-` and `/` as well as `--`.
fn carries_switches(argument: &OsStr) -> bool {
    argument
        .to_string_lossy()
        .to_ascii_lowercase()
        .contains("edge-webview-switches")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_webview2_variable_is_an_override_in_any_case() {
        for name in [
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
            "webview2_user_data_folder",
            "WebView2_Release_Channel_Preference",
        ] {
            assert!(is_override_variable(OsStr::new(name)), "{name}");
        }

        for name in ["PATH", "TFOLIO_WEBVIEW2", "XWEBVIEW2_ARGS"] {
            assert!(!is_override_variable(OsStr::new(name)), "{name}");
        }
    }

    #[test]
    fn the_switches_are_found_however_they_are_written() {
        for argument in [
            "--edge-webview-switches=--remote-debugging-port=9222",
            "--EDGE-WEBVIEW-SWITCHES=--remote-debugging-port=9222",
            "/edge-webview-switches=--remote-debugging-port=9222",
            r"C:\Files\a --edge-webview-switches=--remote-debugging-port=9222 b.pdf",
        ] {
            assert!(carries_switches(OsStr::new(argument)), "{argument}");
        }

        for argument in [
            r"C:\Program Files\TFolio\tfolio.exe",
            r"D:\docs\edge webview notes.pdf",
        ] {
            assert!(!carries_switches(OsStr::new(argument)), "{argument}");
        }
    }
}
