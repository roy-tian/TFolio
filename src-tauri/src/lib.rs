#[cfg(target_os = "windows")]
mod browser_keys;
mod clipboard;
mod handoff;
mod launch;
mod native_menu;
mod pdfium;
mod policy;
mod quit;
mod recent;
mod settings;
mod store;
mod update;
#[cfg(any(target_os = "windows", test))]
mod webview_overrides;
mod window_background;
mod window_state;
mod windows;

use handoff::{move_document, move_document_new_window, take_moved_tabs, HandoffQueue};
use launch::{take_launch_files, LaunchQueue};
use pdfium::{
    add_pdf_bookmark, add_pdf_highlight_annotation, add_pdf_rect_annotation,
    add_pdf_rect_effect_annotation, add_pdf_text_note_annotation, apply_pdf_page_numbers,
    apply_pdf_watermark, cancel_pdf_archive, cancel_pdf_compression,
    cancel_pdf_compression_estimate, cancel_pdf_operation, cancel_pdf_search,
    cancel_word_conversion, cancel_word_open, close_pdf, create_pdf, decide_pdf_signatures,
    delete_pdf_annotations, delete_pdf_bookmark, delete_pdf_pages, discard_pdf_stashes,
    download_pdf_note_font, duplicate_pdf_pages, estimate_pdf_compression, export_compressed_pdf,
    export_pdf, export_pdf_archive, extract_pdf_page_plain_text, extract_pdf_page_text,
    extract_pdf_pages, fit_a4_pdf, flatten_pdf_signatures, insert_pdf_blank_page, insert_pdf_files,
    insert_pdf_pages_from_document, merge_pdf_sources, open_converted_from_path, open_pdf,
    open_pdf_from_path, pdf_annotation_at_point, pdf_file_changed, pdf_text_note_font,
    pick_pdf_path, pick_pdf_paths, print_pdf, read_pdf_sources, release_pdf_compression,
    release_pdf_sources, remove_pdf_page_numbers, remove_pdf_watermark, rename_pdf_bookmark,
    rename_pdf_section, render_pdf_page, render_pdf_page_thumbnail, render_pdf_watermark_preview,
    reorder_pdf_pages, restore_pdf_bookmark, restore_pdf_page_numbers, restore_pdf_pages,
    rotate_pdf_pages, save_pdf, search_pdf_text, set_pdf_file_options, source_sizes,
    word_conversion_available, PdfiumState,
};
#[cfg(feature = "e2e")]
use pdfium::{export_pdf_to, unload_pdf_sources};
use quit::quit_app;
use recent::{
    recent_pdf_view, recent_pdfs, remove_recent_pdf, reveal_recent_pdf, set_recent_pdf_view,
    RecentFiles,
};
use settings::{set_settings, settings};
use tauri::Manager;
use update::{
    check_updates, download_update, install_update, open_update_releases, update_status,
    UpdateState,
};
use window_state::WindowState;
use windows::{find_open_file, open_new_window, AppWindows, DocumentOwners};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Debug builds keep them for debugging the page.
    #[cfg(all(target_os = "windows", not(debug_assertions)))]
    webview_overrides::refuse();

    let mut context = tauri::generate_context!();
    update::configure_install_mode(context.config_mut(), tauri::utils::platform::bundle_type());
    let builder = tauri::Builder::default();

    // Registered first: a second instance just hands its file over and exits.
    // macOS needs none of it (RunEvent::Opened), nor the per-spec e2e run.
    #[cfg(all(not(feature = "e2e"), any(target_os = "linux", target_os = "windows")))]
    let builder = {
        let single_instance =
            tauri_plugin_single_instance::Builder::new().callback(|app, argv, cwd| {
                let target = launch::queue_open(
                    app,
                    launch::open_paths_from_args(
                        argv.into_iter().skip(1),
                        std::path::Path::new(&cwd),
                    ),
                )
                .or_else(|| windows::focus_target(app));

                if let Some(window) = target {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            });

        // A dev-only D-Bus name, or `tauri dev` hands its arguments to a
        // running installed copy and exits. Linux alone allows choosing one.
        #[cfg(debug_assertions)]
        let single_instance = single_instance.dbus_id("com.roytian.tfolio.dev");

        builder.plugin(single_instance.build())
    };

    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build());

    // Debug builds keep F12 for DevTools.
    #[cfg(all(target_os = "windows", not(debug_assertions)))]
    let builder = builder.plugin(browser_keys::init());

    // Cmd+Q must reach the unsaved check; the Dock's Quit and a logout still
    // end the app unasked, since tao gives no hook to refuse them.
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(native_menu::initial_app_menu)
        .on_menu_event(native_menu::handle_menu_event);

    #[cfg(feature = "e2e")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    builder
        .setup(|app| {
            let pdfium = PdfiumState::new(app.handle()).map_err(std::io::Error::other)?;
            // The recent list holds only paths a dialog or drop produced
            // while this app watched, so approving it approves past gestures.
            let recent = RecentFiles::load(app.handle());
            pdfium.approve_paths(recent.stored().iter());
            app.manage(pdfium);
            app.manage(recent);
            app.manage(settings::load(app.handle()));
            app.manage(LaunchQueue::default());
            app.manage(HandoffQueue::default());
            app.manage(AppWindows::default());
            app.manage(DocumentOwners::default());
            app.manage(native_menu::NativeMenuState::default());
            app.manage(UpdateState::default());
            app.manage(policy::AdminPolicy::load());
            app.manage(WindowState::load(app.handle()));
            // Not in the GUI suite: a spec may not reach the network, and
            // nothing a spec drives may install anything over this build.
            #[cfg(not(feature = "e2e"))]
            update::check_in_background(app.handle());
            // This run's launch files wait here for a workspace to open them.
            launch::queue_open(app.handle(), launch::open_paths_from_this_launch());
            // Last, because it is what shows `main`: everything above runs
            // behind the config's hidden first frame.
            window_state::restore(app.handle());
            Ok(())
        })
        // Reloading replaces the page without destroying its window or closing documents.
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                windows::page_started(webview.app_handle(), webview.label());
            }
        })
        // The only place a drop's paths exist before the WebView touches
        // them; `open_pdf_from_path` acts only on paths approved here or by a dialog.
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                if let Some(state) = window.try_state::<PdfiumState>() {
                    state.approve_paths(paths.iter());
                }
            }
            tauri::WindowEvent::Focused(true) => {
                windows::remember_focus(window.app_handle(), window.label());
                #[cfg(target_os = "macos")]
                native_menu::on_window_focused(window.app_handle());
                window_state::remember(window.app_handle(), window)
            }
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                window_state::remember(window.app_handle(), window)
            }
            tauri::WindowEvent::Destroyed => {
                windows::window_gone(window.app_handle(), window.label());
                #[cfg(target_os = "macos")]
                native_menu::on_window_destroyed(window.app_handle(), window.label());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            window_background::set_workspace_background,
            native_menu::sync_macos_menu,
            native_menu::popup_context_menu,
            clipboard::write_clipboard_text,
            policy::admin_policy,
            create_pdf,
            open_pdf,
            open_pdf_from_path,
            open_converted_from_path,
            pdf_file_changed,
            pick_pdf_path,
            pick_pdf_paths,
            read_pdf_sources,
            source_sizes,
            fit_a4_pdf,
            recent_pdfs,
            recent_pdf_view,
            set_recent_pdf_view,
            remove_recent_pdf,
            reveal_recent_pdf,
            render_pdf_page,
            render_pdf_page_thumbnail,
            render_pdf_watermark_preview,
            extract_pdf_page_text,
            extract_pdf_page_plain_text,
            search_pdf_text,
            cancel_pdf_search,
            add_pdf_highlight_annotation,
            add_pdf_rect_annotation,
            add_pdf_rect_effect_annotation,
            add_pdf_text_note_annotation,
            pdf_text_note_font,
            download_pdf_note_font,
            apply_pdf_watermark,
            delete_pdf_annotations,
            pdf_annotation_at_point,
            remove_pdf_watermark,
            apply_pdf_page_numbers,
            remove_pdf_page_numbers,
            restore_pdf_page_numbers,
            cancel_pdf_operation,
            cancel_word_conversion,
            cancel_word_open,
            word_conversion_available,
            settings,
            set_settings,
            update_status,
            check_updates,
            download_update,
            install_update,
            open_update_releases,
            take_launch_files,
            open_new_window,
            quit_app,
            find_open_file,
            move_document,
            move_document_new_window,
            take_moved_tabs,
            reorder_pdf_pages,
            rotate_pdf_pages,
            decide_pdf_signatures,
            flatten_pdf_signatures,
            delete_pdf_pages,
            restore_pdf_pages,
            discard_pdf_stashes,
            insert_pdf_blank_page,
            duplicate_pdf_pages,
            insert_pdf_pages_from_document,
            insert_pdf_files,
            merge_pdf_sources,
            add_pdf_bookmark,
            rename_pdf_bookmark,
            delete_pdf_bookmark,
            restore_pdf_bookmark,
            rename_pdf_section,
            release_pdf_sources,
            #[cfg(feature = "e2e")]
            unload_pdf_sources,
            set_pdf_file_options,
            extract_pdf_pages,
            save_pdf,
            export_pdf,
            #[cfg(feature = "e2e")]
            export_pdf_to,
            print_pdf,
            export_pdf_archive,
            cancel_pdf_archive,
            export_compressed_pdf,
            estimate_pdf_compression,
            cancel_pdf_compression,
            cancel_pdf_compression_estimate,
            release_pdf_compression,
            close_pdf
        ])
        .build(context)
        .expect("error while running TFolio")
        // Built and run in two steps for the one event below, which no builder
        // hook reports.
        .run(|_app, _event| {
            // The tail of a resize the write throttle may still be holding.
            if let tauri::RunEvent::Exit = _event {
                window_state::flush(_app);

                // Conversions stopped with their windows; what they left goes
                // now rather than with a launch's sweep a day later.
                if let Some(pdfium) = _app.try_state::<PdfiumState>() {
                    pdfium.remove_conversion_files();
                }
            }

            // Finder may raise a different window or leave the target minimized.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                if let Some(window) = launch::queue_open(_app, launch::open_paths_from_urls(&urls))
                {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        });
}
