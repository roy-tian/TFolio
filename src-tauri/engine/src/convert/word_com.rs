//! Word and WPS automation over COM, from this process: no script and no
//! shell, so no script policy, constrained language mode or document-control
//! agent holding a `.ps1` can stop it. Late-bound through `IDispatch`, the one
//! surface both suites share.

use std::{
    mem::ManuallyDrop,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

use windows::{
    core::{BSTR, GUID, HSTRING, PCWSTR},
    Win32::{
        Foundation::{
            RPC_E_CALL_REJECTED, RPC_E_SERVERCALL_RETRYLATER, VARIANT_FALSE, VARIANT_TRUE,
        },
        System::{
            Com::{
                CLSIDFromProgID, CoCancelCall, CoCreateInstance, CoEnableCallCancellation,
                CoInitializeEx, CoUninitialize, IDispatch, CLSCTX_LOCAL_SERVER,
                COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED, DISPATCH_FLAGS, DISPATCH_METHOD,
                DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS, EXCEPINFO,
            },
            Ole::DISPID_PROPERTYPUT,
            Threading::GetCurrentThreadId,
            Variant::{VariantClear, VARIANT, VT_BOOL, VT_BSTR, VT_DISPATCH, VT_I4},
        },
    },
};

use super::{BatchOutcome, ConvertJob, ConvertSession, EngineKind, CONVERT_TIMEOUT, START_TIMEOUT};

pub(crate) const WORD_PROG_ID: &str = "Word.Application";
pub(crate) const WPS_PROG_ID: &str = "KWPS.Application";

/// `ExportAsFixedFormat`'s `wdExportFormatPDF`.
const EXPORT_FORMAT_PDF: i32 = 17;
/// `Close`'s `wdDoNotSaveChanges`.
const DO_NOT_SAVE: i32 = 0;
/// `wdAlertsNone`.
const NO_ALERTS: i32 = 0;
/// `msoAutomationSecurityForceDisable`: no macro in a staged copy runs.
const MACROS_OFF: i32 = 3;
/// Given as Word's password for every open: a protected document then fails
/// to open rather than waiting on a prompt nobody can see. Word ignores it on
/// an unprotected one; WPS is not known to, so it is opened as it always was.
const NO_PASSWORD: &str = "tfolio-no-password";
/// `LOCALE_USER_DEFAULT`: the names below are the suites' English ones, which
/// every locale's `GetIDsOfNames` answers.
const LOCALE: u32 = 0x0400;

/// How often a batch looks up from its wait to hear a Stop.
const POLL: Duration = Duration::from_millis(50);
/// What a run past its time is given to answer once its call is cancelled.
const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// A suite still starting, or busy, rejects calls instead of queueing them;
/// a rejected call never ran, so it is asked again for this long.
const BUSY_RETRIES: u32 = 50;
const BUSY_RETRY: Duration = Duration::from_millis(200);

/// HKCR is the merged view of per-user (Click-to-Run) and per-machine (MSI)
/// registration; looking activates nothing.
pub(crate) fn prog_id_installed(prog_id: &str) -> bool {
    windows_registry::CLASSES_ROOT.open(prog_id).is_ok()
}

pub(crate) struct Session {
    prog_id: &'static str,
}

pub(crate) fn open_session(kind: EngineKind) -> Result<Session, String> {
    let prog_id = match kind {
        EngineKind::Word => WORD_PROG_ID,
        EngineKind::Wps => WPS_PROG_ID,
        EngineKind::LibreOffice => return Err("LibreOffice is not driven over COM".into()),
    };

    Ok(Session { prog_id })
}

enum Report {
    /// The automating thread, which a call past its time is cancelled on.
    Ready(u32),
    /// The suite could not be started: the batch moves on untried.
    Refused(String),
    File(Result<(), String>),
    Finished,
}

impl ConvertSession for Session {
    fn convert(&mut self, jobs: &[ConvertJob], cancelled: &dyn Fn() -> bool) -> BatchOutcome {
        if cancelled() {
            return unanswered(Vec::new(), jobs.len(), "stopped by the reader");
        }

        let (reports, heard) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let prog_id = self.prog_id;
        let worker_jobs = jobs.to_vec();
        let worker_stop = Arc::clone(&stop);

        // Never joined: a suite stuck in a dialog holds its thread for as long
        // as the suite lives, and the batch does not wait on it.
        let spawned = thread::Builder::new()
            .name("word-import".into())
            .spawn(move || automate(prog_id, &worker_jobs, &worker_stop, &reports));

        if let Err(error) = spawned {
            return BatchOutcome::Engine(format!("could not be started: {error}"));
        }

        let mut results = Vec::with_capacity(jobs.len());
        let mut worker = None;
        // The suite's start is owed once, with the first file.
        let mut deadline = Instant::now() + START_TIMEOUT + CONVERT_TIMEOUT;
        let mut timed_out = false;

        loop {
            if cancelled() {
                stop.store(true, Ordering::Relaxed);
            }

            let left = deadline.saturating_duration_since(Instant::now());

            // What already arrived is read before the deadline is judged: an
            // answer queued at it would otherwise see the next file's call, or
            // an exited thread's reused id, cancelled.
            match heard.recv_timeout(left.min(POLL)) {
                Ok(Report::Ready(thread)) => worker = Some(thread),
                Ok(Report::Refused(error)) => return BatchOutcome::Engine(error),
                Ok(Report::File(result)) => {
                    results.push(result);
                    deadline = Instant::now() + CONVERT_TIMEOUT;
                }
                Ok(Report::Finished) | Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) if Instant::now() >= deadline => {
                    timed_out = true;
                    stop.store(true, Ordering::Relaxed);

                    if let Some(worker) = worker {
                        cancel_call(worker);
                    }

                    break;
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
        }

        if timed_out {
            // The cancelled call's own answer, if the suite gives one back.
            let grace = Instant::now() + CANCEL_GRACE;

            while let Ok(Report::File(result)) =
                heard.recv_timeout(grace.saturating_duration_since(Instant::now()))
            {
                results.push(result);
            }
        }

        // Unset `stop` with files unanswered is a worker that died on its own.
        let reason = if timed_out {
            "did not finish in time"
        } else if stop.load(Ordering::Relaxed) {
            "stopped by the reader"
        } else {
            "the automating thread ended before answering"
        };

        unanswered(results, jobs.len(), reason)
    }

    fn finish(&mut self) {
        // The automating thread quits the suite as its batch ends.
    }
}

/// From a thread with an apartment of its own: the batch's thread may be one a
/// pool lends out, which this must not leave initialized.
fn cancel_call(worker: u32) {
    let canceller = thread::Builder::new()
        .name("word-import-cancel".into())
        .spawn(move || {
            // SAFETY: this short-lived thread's own apartment, entered and
            // left here; a call no longer in flight fails the cancel, which
            // changes nothing.
            unsafe {
                let entered = CoInitializeEx(None, COINIT_MULTITHREADED);
                let _ = CoCancelCall(worker, 0);

                if entered.is_ok() {
                    CoUninitialize();
                }
            }
        });

    if let Ok(canceller) = canceller {
        let _ = canceller.join();
    }
}

/// Files a run never answered become refusals for the next engine, in order.
fn unanswered(mut results: Vec<Result<(), String>>, jobs: usize, reason: &str) -> BatchOutcome {
    results.truncate(jobs);

    while results.len() < jobs {
        results.push(Err(reason.into()));
    }

    BatchOutcome::Done(results)
}

/// The whole batch on a thread of its own, in the single-threaded apartment
/// Office's automation expects.
fn automate(prog_id: &str, jobs: &[ConvertJob], stop: &AtomicBool, reports: &mpsc::Sender<Report>) {
    // SAFETY: this thread's own apartment, left with `CoUninitialize` below
    // once every interface it holds is released.
    let entered = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };

    if entered.is_err() {
        let _ = reports.send(Report::Refused(format!(
            "COM could not start: {}",
            entered.message()
        )));
        return;
    }

    // SAFETY: lets another thread cancel this one's outgoing calls; a failure
    // only leaves a timed-out call uncancellable.
    unsafe {
        let _ = CoEnableCallCancellation(None);
        let _ = reports.send(Report::Ready(GetCurrentThreadId()));
    }

    // Scoped, so the suite is released before the apartment closes.
    match Suite::start(prog_id) {
        Err(error) => {
            let _ = reports.send(Report::Refused(error));
        }
        Ok(suite) => {
            for job in jobs {
                if stop.load(Ordering::Relaxed) {
                    break;
                }

                let _ = reports.send(Report::File(suite.convert(job)));
            }

            suite.quit();
        }
    }

    let _ = reports.send(Report::Finished);

    // SAFETY: pairs the successful `CoInitializeEx` above.
    unsafe { CoUninitialize() };
}

struct Suite {
    application: IDispatch,
    word: bool,
}

impl Suite {
    fn start(prog_id: &str) -> Result<Self, String> {
        let name = HSTRING::from(prog_id);

        // SAFETY: COM calls on this thread's initialized apartment.
        let application: IDispatch = unsafe {
            let class = CLSIDFromProgID(&name)
                .map_err(|error| format!("is not registered: {}", error.message()))?;

            CoCreateInstance(&class, None, CLSCTX_LOCAL_SERVER)
                .map_err(|error| format!("could not be started: {}", error.message()))?
        };

        let suite = Self {
            application,
            word: prog_id == WORD_PROG_ID,
        };

        // A suite that refuses its setup runs all the same: quit here, or it
        // stays behind hidden with nothing left to quit it.
        if let Err(error) = suite.prepare() {
            suite.quit();
            return Err(error);
        }

        Ok(suite)
    }

    fn prepare(&self) -> Result<(), String> {
        put(&self.application, "Visible", Variant::bool(false))?;
        put(&self.application, "DisplayAlerts", Variant::int(NO_ALERTS))?;
        // WPS may not know it; a refusal leaves its own default.
        let _ = put(
            &self.application,
            "AutomationSecurity",
            Variant::int(MACROS_OFF),
        );

        Ok(())
    }

    fn convert(&self, job: &ConvertJob) -> Result<(), String> {
        let documents = invoke(
            &self.application,
            "Documents",
            DISPATCH_METHOD | DISPATCH_PROPERTYGET,
            Vec::new(),
        )?
        .dispatch("Documents")?;

        // FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, PasswordDocument.
        let mut open = vec![
            Variant::text(&job.staged.to_string_lossy()),
            Variant::bool(false),
            Variant::bool(true),
            Variant::bool(false),
        ];

        if self.word {
            open.push(Variant::text(NO_PASSWORD));
        }

        let document = invoke(&documents, "Open", DISPATCH_METHOD, open)?.dispatch("Open")?;

        // OutputFileName, ExportFormat, OpenAfterExport.
        let exported = invoke(
            &document,
            "ExportAsFixedFormat",
            DISPATCH_METHOD,
            vec![
                Variant::text(&job.output.to_string_lossy()),
                Variant::int(EXPORT_FORMAT_PDF),
                Variant::bool(false),
            ],
        );
        let _ = invoke(
            &document,
            "Close",
            DISPATCH_METHOD,
            vec![Variant::int(DO_NOT_SAVE)],
        );

        exported.map(drop)
    }

    fn quit(self) {
        let _ = invoke(&self.application, "Quit", DISPATCH_METHOD, Vec::new());
    }
}

fn put(object: &IDispatch, name: &str, value: Variant) -> Result<(), String> {
    invoke(object, name, DISPATCH_PROPERTYPUT, vec![value]).map(drop)
}

fn invoke(
    object: &IDispatch,
    name: &str,
    flags: DISPATCH_FLAGS,
    mut arguments: Vec<Variant>,
) -> Result<Variant, String> {
    let mut attempt = 0;

    loop {
        match invoke_once(object, name, flags, &mut arguments) {
            Err(Failure::Busy) if attempt < BUSY_RETRIES => {
                attempt += 1;
                thread::sleep(BUSY_RETRY);
            }
            Err(Failure::Busy) => return Err(format!("{name}: the application stayed busy")),
            Err(Failure::Said(message)) => return Err(message),
            Ok(result) => return Ok(result),
        }
    }
}

enum Failure {
    Busy,
    Said(String),
}

impl Failure {
    fn of(name: &str, error: &windows::core::Error, description: String) -> Self {
        if error.code() == RPC_E_CALL_REJECTED || error.code() == RPC_E_SERVERCALL_RETRYLATER {
            Self::Busy
        } else if description.is_empty() {
            Self::Said(format!("{name}: {}", error.message()))
        } else {
            Self::Said(format!("{name}: {description}"))
        }
    }
}

/// `arguments` in their natural order, and left so for a retry.
fn invoke_once(
    object: &IDispatch,
    name: &str,
    flags: DISPATCH_FLAGS,
    arguments: &mut [Variant],
) -> Result<Variant, Failure> {
    let wide = HSTRING::from(name);
    let names = [PCWSTR(wide.as_ptr())];
    let mut id = 0;

    // SAFETY: one name, one id slot, both alive for the call.
    unsafe { object.GetIDsOfNames(&GUID::zeroed(), names.as_ptr(), 1, LOCALE, &mut id) }
        .map_err(|error| Failure::of(name, &error, String::new()))?;

    // `DISPPARAMS` lists arguments last first.
    arguments.reverse();

    let putting = flags == DISPATCH_PROPERTYPUT;
    let mut named = DISPID_PROPERTYPUT;
    let params = DISPPARAMS {
        rgvarg: arguments.as_mut_ptr().cast(),
        rgdispidNamedArgs: if putting {
            &mut named
        } else {
            std::ptr::null_mut()
        },
        cArgs: arguments.len() as u32,
        cNamedArgs: u32::from(putting),
    };
    let mut result = Variant(VARIANT::default());
    let mut exception = Exception(EXCEPINFO::default());

    // SAFETY: `params` points into `arguments` and `named`, and `result` and
    // `exception` are ours to fill; all outlive the call.
    let called = unsafe {
        object.Invoke(
            id,
            &GUID::zeroed(),
            LOCALE,
            flags,
            &params,
            Some(&mut result.0),
            Some(&mut exception.0),
            None,
        )
    };

    arguments.reverse();

    called.map_err(|error| Failure::of(name, &error, exception.description()))?;

    Ok(result)
}

/// An owned `VARIANT`, cleared once: what it holds (a string, an interface)
/// is released with it. Transparent, so a slice of these is a `VARIANT` array.
#[repr(transparent)]
struct Variant(VARIANT);

impl Variant {
    fn bool(value: bool) -> Self {
        let mut variant = VARIANT::default();

        // SAFETY: a freshly zeroed VARIANT, tagged with the field it sets.
        unsafe {
            let inner = &mut *variant.Anonymous.Anonymous;
            inner.vt = VT_BOOL;
            inner.Anonymous.boolVal = if value { VARIANT_TRUE } else { VARIANT_FALSE };
        }

        Self(variant)
    }

    fn int(value: i32) -> Self {
        let mut variant = VARIANT::default();

        // SAFETY: as in `bool`.
        unsafe {
            let inner = &mut *variant.Anonymous.Anonymous;
            inner.vt = VT_I4;
            inner.Anonymous.lVal = value;
        }

        Self(variant)
    }

    fn text(value: &str) -> Self {
        let mut variant = VARIANT::default();

        // SAFETY: as in `bool`; the string is freed by `VariantClear`.
        unsafe {
            let inner = &mut *variant.Anonymous.Anonymous;
            inner.vt = VT_BSTR;
            inner.Anonymous.bstrVal = ManuallyDrop::new(BSTR::from(value));
        }

        Self(variant)
    }

    /// The object a call answered with, kept past this VARIANT's clearing.
    fn dispatch(self, name: &str) -> Result<IDispatch, String> {
        // SAFETY: read only after the tag says which field holds it.
        unsafe {
            let inner = &*self.0.Anonymous.Anonymous;

            if inner.vt != VT_DISPATCH {
                return Err(format!("{name}: answered with no object"));
            }

            (*inner.Anonymous.pdispVal)
                .clone()
                .ok_or_else(|| format!("{name}: answered with no object"))
        }
    }
}

impl Drop for Variant {
    fn drop(&mut self) {
        // SAFETY: each VARIANT here is cleared exactly once, by its owner.
        let _ = unsafe { VariantClear(&mut self.0) };
    }
}

/// The strings a failed call describes itself with, freed once read.
struct Exception(EXCEPINFO);

impl Exception {
    fn description(&self) -> String {
        self.0.bstrDescription.to_string().trim().to_string()
    }
}

impl Drop for Exception {
    fn drop(&mut self) {
        // SAFETY: the callee filled these (or left them null, which frees
        // nothing), and they are dropped exactly once, here.
        unsafe {
            ManuallyDrop::drop(&mut self.0.bstrSource);
            ManuallyDrop::drop(&mut self.0.bstrDescription);
            ManuallyDrop::drop(&mut self.0.bstrHelpFile);
        }
    }
}
