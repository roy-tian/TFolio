# Repository Constraints

## Workflow

- Put tool output under `artifacts/<tool>/`, temporary manual samples in `.temp/`, and persistent
  test fixtures beside their tests.
- Keep skills in `.agents/skills/`; `.claude/skills/` contains symlinks only.
- TypeScript has no formatter: use two-space indent, double quotes, and no semicolons.
- Add UI primitives through shadcn's pinned `base-nova` registry.
- Comments explain only the non-obvious WHY, concisely.
- Past about 1,000 lines, review whether splitting a file improves clarity.
- Commits are conventional, with `- ` bullet bodies.
- `src-tauri/engine` (`tfolio-engine`) must not depend on Tauri and has no `e2e` feature: the app
  resolves paths into `EnginePaths` and owns commands, dialogs, windows, path approval, IPC image
  encoding, the async runtime, and e2e choices.

## Validation

- Before a PR, run `bun run version:check`, `bun run build`, and on `src-tauri/Cargo.toml` Cargo
  `fmt --all -- --check` (plain `fmt` skips the engine) and `clippy --locked -- -D warnings`; then
  `bun run test:all` for backend or GUI changes, else `bun run test` and Cargo `test --locked`.
- PDFium-dependent Rust tests are `#[ignore]`d and need `pdfium:download` and `fonts:download`
  (`test:all` runs both); missing fonts fail them.
- CI runs only for `master` (nothing checks `develop`), takes Bun from `packageManager`, and lints
  with the newest stable Rust, whose clippy is stricter: run `rustup check` before a release.
- Run the GUI suite only through `test:e2e:headless`, which reruns the last `test:e2e:build` with
  each of four lanes on its own Xvfb (an unfocused app fails focus-driven popups). Never run Cargo
  meanwhile: debug builds overwrite the `target/debug/tfolio` each spec relaunches. For one spec,
  spread `wdio.conf.ts` in a throwaway `.temp/` config that overrides a lane's `wdio:specs`.
- Specs under `test/e2e/extended/` lock frame timing and pointer feel, which load jitters: CI runs
  them, a local run only with `TFOLIO_E2E_EXTENDED=1`, needed after touching what they lock.
- An e2e test proves only what the GUI can (wiring, dialogs, focus, layout); what the engine or a
  unit test proves gets one smoke test per feature.
- e2e cannot drive native dialogs: use `window.__tfolioE2E` in e2e mode, and `seedSettings` for
  settings that must survive refresh.
- A spec's event reaches only listeners already bound, and the app binds some IPC turns after a
  reload paints: `emitDrag` waits on the e2e build's `html[data-file-drops]` mark.
- WebDriver input is not real input: scripted keys ignore `preventDefault`, typing appends over a
  selection, clicks make no `dblclick` or hover. `test/e2e/nativePointer.ts` drives real pointers.
- GUI tests drive only `main`: check multi-window changes manually, a different file per window, and
  launch handling by launching the built binary with a PDF path twice.
- Security changes also need `bun run tauri:build` and a check for new CSP violations: the e2e build
  runs the production CSP, so a `securitypolicyviolation` listener in a spec can do it.

## Release

- Release from the default branch: merge the working branch `--no-ff` as
  `chore(release): merge develop for <version>`, then `bun run release <version>` aligns the four
  version files and commits `chore(release): <version>`, running no checks: push only after
  `bun run preflight` passes, then dispatch the `Release` workflow (notes: the commit subjects).
- Never push release tags: Release builds every platform into a draft and publishes it, creating the
  tag, only after every build and that commit's CI pass.
- Only CI signs installers (`preflight` builds `--no-bundle`); regenerating the signing key strands
  installed copies on their current version.
- The landing page lives only on `gh-pages` and reads the latest release at load, so releases do not
  change it; its `assets/icon.svg` is a copy of `app-small.svg`.

## Persistence and windows

- Persist TOML through `store.rs` in app data, never `localStorage`, and validate loaded,
  user-editable settings. Settings writes replace the whole document; other windows sync through
  `settings://changed`, and theme and language apply only at boot.
- PDFium, settings, recent files, and approved paths are process-wide; documents belong to windows.
- Every command returning a new document, in-memory ones included, uses `record_document`, so an
  open finishing after window destruction releases it. Close documents in Rust on window destruction
  and page reload; frontend cleanup is insufficient.
- Check `find_open_file` before opening, so no file gets two edit histories. It matches file
  identity (`FileKey`), never spelling, and takes the caller's live tab ids, as their ownership
  entries may be awaiting close. A file reopened after another writer changed it reloads its tab,
  asking first over unsaved work; saves record their own writes as not changes.
- Never reuse window labels: delayed events must not reach replacement windows. New windows inherit
  `tauri.conf.json`; production capabilities must cover `window-*`.
- File-manager launches steal OS focus: route them to the last focused app window. Launch files and
  tabs moved in from another window wait in Rust, per window, until its page takes them: events
  reach only pages already listening.
- Linux's desktop entry needs `%F` (missing from Tauri's template). Single-instance arguments must
  be absolute: relative paths resolve against the running process's directory.
- Installers offer TFolio for PDFs, never claiming a default: `tauri.windows.conf.json` empties
  Tauri's `fileAssociations`, which set Windows defaults, and `installer-hooks.nsh` and
  `pdf-association.wxs` list `TFolio.PDF` only in `.pdf`'s `OpenWithProgids` and
  `RegisteredApplications`.

## Security and path approval

- Keep production CSP restrictive; relax only `devCsp`. The Base UI select (the page numbers'
  blank-pages choice) has a known `style-src-elem` violation; new sources are regressions.
- Capabilities do not gate custom `generate_handler!` commands: validate arguments in Rust. Do not
  register the transitive `tauri-plugin-fs` plugin.
- Path-based opens and file sources require `ensure_approved` except in e2e. Approval comes only
  from Rust-observed OS paths, dialogs, or the separate recent-files store, never from editable
  settings: an approved open also binds a later save destination.
- Administrator policies (`HKLM\SOFTWARE\Policies\TFolio`, `policy.rs`, read once per launch) only
  turn features off, refused in the Rust commands concerned; none approves paths or names addresses.
- `export_pdf` reduces suggested names with `Path::file_name()`; `save_pdf` uses only the recorded
  source. Export dialogs return only their own extension, added to any other name typed, and ask
  again where that name is taken (`export_dialog.rs`): a document-control agent encrypts by
  extension, so a PDF saved as `.txt` would be written in the clear.
- A document-control agent trusts tfolio.exe wherever its folder is copied, so nothing the reader
  sets may choose what it loads: release builds read no `PDFIUM_LIB_PATH` or `TFOLIO_FONT_PATH`, and
  a Windows release loads only the `pdfium.dll` whose SHA-256 `build.rs` took from
  `resources/pdfium`, hashed through a handle that blocks writes, renames and deletes until it is
  loaded (signing the DLL would need the hash taken after).
- WebView2 runs in msedgewebview2.exe, beyond a document-control agent's hold on TFolio: on Windows
  Rust writes every copy (`write_clipboard_text`), a refused one reported, never retried in the
  WebView, and release builds turn off its browser keys (`browser_keys.rs`; its print preview saves
  PDFs), drop every `WEBVIEW2_*` variable, and refuse `edge-webview-switches` in any argument
  (`webview_overrides.rs`): a debugging port or another runtime hands the page to any process.

## WebView UI

- Ship no `group-has-*`, `peer-has-*`, `group-focus-within-*`, `space-*`, `divide-*`, `*:last:` or
  `has-[…]` holding a combinator (`has-[a_b]`), even in snippets or comments, nor a breakpoint past
  `sm:` (the window's `minWidth`; no `md:` and up, no `container`): each makes WebView2 or WebKit
  restyle everything per DOM change, focus or resize (`toolbar-tooltips.e2e.ts` guards).
- `--sidebar-width` and `--sidebar-inset` are registered and not inherited (inherited, every width
  change restyled the window): an element they place takes `useSidebarSized`'s ref.
- WebView2's smooth jumps are capped at WebKit's 200 ms by `additionalBrowserArgs` in
  `tauri.conf.json`, which replaces wry's default `--disable-features` list, so it restates it.
- On Linux the borderless window's outer 5px resizes it and no pointer event reaches the WebView
  there: keep bars and handles clear of it.
- Menus are the platform's: AppKit's on macOS (`popupNativeContextMenu`, `useNativeDropdown`), the
  WebView's only if that popup fails. On Windows 11 menus and popovers wear `#acrylic`
  (`index.html`): a CSS blur leaves the sharp original showing wherever Mica shows.
- Corner messages go through `src/lib/notices.ts`; an error about a control on screen stays by it.
- A control that cannot act stays on screen, greyed: no hover ground, the not-allowed cursor, and a
  tooltip saying why it is off, naming no shortcut. A Button's or Toggle's own hover classes take
  `not-disabled:hover:`, as a plain `hover:` loses to the variant's.
- Eleven locales share every layout: menus and popovers take their content's width
  (`w-auto min-w-*`), never a fixed one, and a row too narrow wraps or drops its icons before
  cutting a word. Check a new label in every locale at 640 wide. A language badge names a language,
  never a country.
- Fetch what a copy writes at selection time: WebKit refuses a clipboard write that awaits IPC.
- A menu entry that starts an edit in place unmounts its content on close (no fade) and answers
  `finalFocus` false: a fading Base UI menu takes focus back from the field, ending the edit.
- Navigation moves the page being read through `CurrentPage.goTo`, never the tracker's `set`: at a
  document's end, where a page cannot reach the top, only `goTo` keeps it the page being read
  (`pickReadingPage`). An in-place edit that clamps the scroll, and a zoom's or resize's
  re-anchoring, call `reland`; an edit that renumbers the pages calls `renumbered`.
- The reading view has one right-click menu (`ViewerMenu`), for a page's text and the page: a Base
  UI context-menu trigger stops the event where it lands, so nested triggers starve the outer one.
- Render in Rust; send images as raw IPC binary for the decode worker's `createImageBitmap`
  (`imageDecode.ts`), never `blob:`. Page canvases are `bitmaprenderer`: read pixels through a 2d
  copy, and release bitmaps with `transferFromImageBitmap(null)`, as resizing keeps them.

## PDF editing and cancellation

- Only PDFium parses opened PDFs; `lopdf` parses only PDFium's fresh output, for what PDFium can't.
- Page reordering calls the raw `FPDF_MovePages` binding (`page_reorder.rs`), bypassing
  `pdfium-render`'s page index cache: never keep a `PdfPage` alive past one engine call.
- `FPDF_ImportPages` leaves references into the source (`/Parent`, `/Prev`, `/First`, half-copied
  arrays) that a save follows once the source closes, crashing the app: `reread` the taking document
  before its source closes, and copy through `detached_pages` where the copy outlives its source or
  `LinkedAnnotations` says pop-ups or widgets would bring dead links (`Headed::Home`, back into its
  own document, keeps a widget's field). It copies no field either: a copy drawing in a signature
  whose widget hangs under its field takes the source flattened whole (`whole_flattened`).
- Validate insertion bounds in the engine, e2e builds included; reject out-of-range positions.
- Cancellation commands use only the small operations lock, never `spawn_blocking`, whose pool may
  wait on the PDFium lock held by the operation being cancelled.
- Long loops under the shared PDFium lock check for cancellation between pages and files and return
  an explicit completion result; a cancel rolls back rebuild snapshots, and built copies publish
  only on completion.
- Annotation deletion and hit testing target only this session's mark IDs, never existing
  annotations or positions inferred from undo history.
- Watermarks and page numbers are session-owned appended content, not redaction, and input content
  once reopened. Save a document carrying them, or copies of their pages, only to copies, checking
  symlink-resolved source paths on every write.
- Every PDFium write breaks every digital signature. A file a document opened, or a file added with
  intact signatures (byte ranges checked on disk, off the lock, never the CMS), is never written
  over, even after Save As rebinds the document; an unchanged document's Save As copies its bytes.
  Changes and new files that break intact signatures wait for the reader's flatten-or-keep answer,
  recorded and enforced by the engine per document (per signed file for added files); a document
  flattens in place only before its first change, a new file its own copy.
- `fit_to_a4` lifts this session's watermark and page numbers off its copy only where
  `verify_owned_tail` holds, and closes the stripped copy through `MergeDraft`, under the lock,
  however the run ends.

## Files added to a document

- How files and pages are dropped, chosen, folded, previewed and laid out is deliberate design,
  locked by the e2e specs: ask before changing it.
- Added files become the document's own files (engine `SectionBook`), read through the window's file
  sources (`read_pdf_sources`) and imported by `insert_pdf_files`, which releases them; sources
  never added go by `release_pdf_sources`.
- File sources are read-only and not documents: no `record_document`, recent files, save binding, or
  `find_open_file`. Each window's registry releases them on window destruction and on reload up to
  the id cutoff taken at release. A source whose mtime or size changed since it was read is refused
  once it must be read again (the e2e build's `unload_pdf_sources` forces that).
- `batchLimits.ts` mirrors the engine's `MAX_MERGE_FILES` and `MAX_MERGE_BYTES`.
- A file is never parted (the engine refuses such a reorder): pages move only within their file
  (`landingInFile`), files only whole. Pages pasted or carried in join the file they land in, as do
  files dropped between two of its pages (`!between_files`: no new file, bookmark or foreign-page
  restriction, but still `signed_added`'s signature check); a deleted page keeps its file for undo.
- Pages an added file brought, and copies of them, are foreign: `save` refuses while any remain, and
  Save As never writes the document's own file. A document that cannot overwrite its own file
  (sourceless, holding foreign or merged pages, still shown as several files, carrying watermark or
  page numbers, or an edited signed file) saves through Save As (`saveAsOnly`).
- Save As writes one bookmark per file (lopdf) and the blank pages between files; compressed copies
  and splits by bookmarks work from those bytes (`combined_bytes`). Blanks are never document pages:
  structure commands never see them, and the engine reports where Save As will put them
  (`SectionBook::padding`), which a drag's `paddingPositions` must match.
- Pages are laid out by one `PageThumbnails`, never mounted twice: in the sidebar, or as the page
  grid laid over the reading view (`inert`, still laid out).
- A file folded to its name is one flow cell (`flowItems`): `flowLanding` counts cells, so every
  landing goes through `pagesBeforeSlot` before it names a page.
- The page clipboard is one store per window (`holdPages` in `lib/pageClipboard.ts`); sessions keep
  no copy. It holds the last pages cut or copied, as their document's page numbers, until that
  document's next structure edit. Another document pastes them as copies only while their own has no
  structure edit in flight or landed since (`pagesStanding`, asked again after any prompt and as the
  copy is made); a cut pasted there is deleted by its own document once the copy lands.

## Word and image import

- Images and Word files open as converted, sourceless in-memory PDFs recorded as
  `DocumentFile::Converted`, so reopening the source finds their tab until Save As binds a PDF.
  `openSources.ts` mirrors the engine's `MERGE_IMAGE_EXTENSIONS`.
- Convert only through installed suites (Word, then LibreOffice; Windows has Word alone), detected
  without starting one; e2e passes `WordSuites::Absent`. Never offer WPS: a document-control agent
  that lets Word through need not let it.
- Windows drives Word over COM from this process (`word_com.rs`), never a script, which script
  policies, constrained language mode and document-control agents stop. A call that times out or the
  reader stops is cancelled (`CoCancelCall`, the wait in `watch.rs`); Word, not spawned by this run,
  is never killed and may write after a cancel, so each batch and engine names its files apart.
- Suites read a staged copy, never the reader's file. Kill only processes this run spawned, never by
  name; a non-PDF output refuses that file.

## Fonts

- Font downloads accept no caller-controlled URL or destination. Pin host, commit, size, and
  SHA-256; verify bytes before writing and write the compiled-in OFL license before the font.
- Embedded fonts need TrueType outlines, subset permission, and glyph coverage. Resolve variable
  fonts to Regular before subsetting because PDFium ignores axis positions; skip unsuitable faces.

## Updates

- Check for updates in Rust, at startup and whenever About opens, never in e2e or under the
  `DisableUpdates` policy; no command takes a URL. Keep the endpoint and verifying key in
  `tauri.conf.json`; exclude updater commands from WebView capabilities.
- Installing an update restarts the process, discarding unsaved work in every window: confirm if any
  window has unsaved work or cannot answer. Refuse in debug builds, where the plugin, finding no
  bundle type under `target/`, replaces the running binary itself.
- Keep downloaded installers and their release signatures in the cache directory, away from
  `settings.toml`. Verify against the compiled-in key before offering an installer and again before
  installing (`.deb` and `.rpm` run as root); match a cached installer by its signature against this
  run's feed, never by an on-disk version: an older release may also have a valid signature.
