//! Word automation over COM, from this process: no script and no shell, so no
//! script policy, constrained language mode or document-control agent holding
//! a `.ps1` can stop it. Late-bound through `IDispatch`, which needs no type
//! library of any one Word version.

use std::{
    mem::ManuallyDrop,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex, PoisonError,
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

use super::{
    watch::{unanswered, watch, Limits, Report, STOPPED},
    BatchOutcome, ConvertJob, ConvertSession, CONVERT_TIMEOUT, START_TIMEOUT,
};

const WORD_PROG_ID: &str = "Word.Application";

/// `ExportAsFixedFormat`'s `wdExportFormatPDF`.
const EXPORT_FORMAT_PDF: i32 = 17;
/// `Close`'s and `Quit`'s `wdDoNotSaveChanges`.
const DO_NOT_SAVE: i32 = 0;
/// `wdAlertsNone`.
const NO_ALERTS: i32 = 0;
/// `msoAutomationSecurityForceDisable`: no macro in a staged copy runs.
const MACROS_OFF: i32 = 3;
/// Given as every open's password: a protected document then fails to open
/// rather than waiting on a prompt nobody can see. Word ignores it on an
/// unprotected one.
const NO_PASSWORD: &str = "tfolio-no-password";
/// `LOCALE_USER_DEFAULT`: the names below are Word's English ones, which every
/// locale's `GetIDsOfNames` answers.
const LOCALE: u32 = 0x0400;

/// How often a batch looks up from its wait to hear a Stop.
const POLL: Duration = Duration::from_millis(50);
/// What a call cancelled for a Stop or an overrun is given to answer.
const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// What quitting Word is waited on once every file has answered: its PDFs are
/// written by then, and Word is left to finish quitting on its own.
const QUIT_TIMEOUT: Duration = Duration::from_secs(10);
const LIMITS: Limits = Limits {
    start: START_TIMEOUT,
    file: CONVERT_TIMEOUT,
    grace: CANCEL_GRACE,
    quit: QUIT_TIMEOUT,
    poll: POLL,
};
/// Word still starting, or busy, rejects calls instead of queueing them;
/// a rejected call never ran, so it is asked again for this long.
const BUSY_RETRIES: u32 = 50;
const BUSY_RETRY: Duration = Duration::from_millis(200);

/// HKCR is the merged view of per-user (Click-to-Run) and per-machine (MSI)
/// registration; looking activates nothing. WPS's "compatible with Microsoft
/// Office" option registers `Word.Application` for itself, so a server that
/// is not WINWORD.EXE is not Word. One neither view shows is taken on trust.
pub(crate) fn word_installed() -> bool {
    let classes = &windows_registry::CLASSES_ROOT;
    let Ok(class) = classes
        .open(format!(r"{WORD_PROG_ID}\CLSID"))
        .and_then(|key| key.get_string(""))
    else {
        return false;
    };

    [r"CLSID", r"WOW6432Node\CLSID"]
        .iter()
        .find_map(|root| {
            classes
                .open(format!(r"{root}\{class}\LocalServer32"))
                .and_then(|key| key.get_string(""))
                .ok()
        })
        .is_none_or(|server| server.to_ascii_lowercase().contains("winword.exe"))
}

pub(crate) struct Session;

/// The last batch's worker, which a Stop or a slow quit may have left behind
/// still quitting Word: the next batch waits on it a while rather than start a
/// second Word beside it, or reach the one on its way out.
static PREVIOUS: Mutex<Option<mpsc::Receiver<()>>> = Mutex::new(None);
/// Past this a worker is taken as stuck with a Word that will not quit.
const PREVIOUS_WAIT: Duration = Duration::from_secs(15);

/// Polled, so a Stop is heard while waiting.
fn wait_for_previous(cancelled: &dyn Fn() -> bool) {
    let previous = PREVIOUS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
    let Some(previous) = previous else {
        return;
    };
    let until = Instant::now() + PREVIOUS_WAIT;

    while Instant::now() < until && !cancelled() {
        match previous.recv_timeout(POLL) {
            Err(RecvTimeoutError::Timeout) => {}
            // Never sent on: the worker's end drops its half.
            Ok(()) | Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

impl ConvertSession for Session {
    fn convert(&mut self, jobs: &[ConvertJob], cancelled: &dyn Fn() -> bool) -> BatchOutcome {
        wait_for_previous(cancelled);

        if cancelled() {
            return unanswered(Vec::new(), jobs.len(), STOPPED);
        }

        let (reports, heard) = mpsc::channel();
        let (gone, going) = mpsc::channel::<()>();
        let stop = Arc::new(AtomicBool::new(false));
        let worker_jobs = jobs.to_vec();
        let worker_stop = Arc::clone(&stop);

        // Never joined: Word stuck in a dialog holds its thread for as long as
        // Word lives, and the batch does not wait on it.
        let spawned = thread::Builder::new()
            .name("word-import".into())
            .spawn(move || {
                automate(&worker_jobs, &worker_stop, &reports);
                drop(gone);
            });

        if let Err(error) = spawned {
            return BatchOutcome::Engine(format!("could not be started: {error}"));
        }

        *PREVIOUS.lock().unwrap_or_else(PoisonError::into_inner) = Some(going);

        watch(&heard, jobs.len(), &LIMITS, cancelled, &stop, &cancel_call)
    }

    fn finish(&mut self) {
        // The automating thread quits Word as its batch ends.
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

/// The whole batch on a thread of its own, in the single-threaded apartment
/// Office's automation expects.
fn automate(jobs: &[ConvertJob], stop: &AtomicBool, reports: &mpsc::Sender<Report>) {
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
    match Suite::start(stop) {
        Err(error) => {
            let _ = reports.send(Report::Refused(error));
        }
        Ok(suite) => {
            for job in jobs {
                if stop.load(Ordering::Relaxed) {
                    break;
                }

                let _ = reports.send(Report::File(suite.convert(job, stop)));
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
}

impl Suite {
    fn start(stop: &AtomicBool) -> Result<Self, String> {
        // A cancel cannot reach a start not yet begun: a Stop heard first
        // starts no Word at all.
        if stop.load(Ordering::Relaxed) {
            return Err(STOPPED.into());
        }

        let name = HSTRING::from(WORD_PROG_ID);

        // SAFETY: COM calls on this thread's initialized apartment.
        let application: IDispatch = unsafe {
            let class = CLSIDFromProgID(&name)
                .map_err(|error| format!("is not registered: {}", error.message()))?;

            CoCreateInstance(&class, None, CLSCTX_LOCAL_SERVER)
                .map_err(|error| format!("could not be started: {}", error.message()))?
        };

        let suite = Self { application };

        // Word refusing its setup runs all the same: quit here, or it stays
        // behind hidden with nothing left to quit it.
        if let Err(error) = suite.prepare(stop) {
            suite.quit();
            return Err(error);
        }

        Ok(suite)
    }

    fn prepare(&self, stop: &AtomicBool) -> Result<(), String> {
        let stop = Some(stop);

        put(&self.application, "Visible", Variant::bool(false), stop)?;
        put(
            &self.application,
            "DisplayAlerts",
            Variant::int(NO_ALERTS),
            stop,
        )?;
        // A policy-locked install may refuse it; its own setting then stands.
        let _ = put(
            &self.application,
            "AutomationSecurity",
            Variant::int(MACROS_OFF),
            stop,
        );

        Ok(())
    }

    /// Closing is not given `stop`: a document left open holds its staged copy.
    fn convert(&self, job: &ConvertJob, stop: &AtomicBool) -> Result<(), String> {
        let stop = Some(stop);
        let documents = invoke(
            &self.application,
            "Documents",
            DISPATCH_METHOD | DISPATCH_PROPERTYGET,
            Vec::new(),
            stop,
        )?
        .dispatch("Documents")?;

        // FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, PasswordDocument.
        let open = vec![
            Variant::text(&job.staged.to_string_lossy()),
            Variant::bool(false),
            Variant::bool(true),
            Variant::bool(false),
            Variant::text(NO_PASSWORD),
        ];
        let document = invoke(&documents, "Open", DISPATCH_METHOD, open, stop)?.dispatch("Open")?;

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
            stop,
        );
        let _ = invoke(
            &document,
            "Close",
            DISPATCH_METHOD,
            vec![Variant::int(DO_NOT_SAVE)],
            None,
        );

        exported.map(drop)
    }

    /// A document a cancelled call left open must not hold the quit on a
    /// save prompt nobody can see.
    fn quit(self) {
        let _ = invoke(
            &self.application,
            "Quit",
            DISPATCH_METHOD,
            vec![Variant::int(DO_NOT_SAVE)],
            None,
        );
    }
}

fn put(
    object: &IDispatch,
    name: &str,
    value: Variant,
    stop: Option<&AtomicBool>,
) -> Result<(), String> {
    invoke(object, name, DISPATCH_PROPERTYPUT, vec![value], stop).map(drop)
}

/// `stop`, where given, refuses the call once raised, retries included: a
/// cancel reaches only a call in flight, so one that landed between calls
/// would otherwise leave the next to run its full length.
fn invoke(
    object: &IDispatch,
    name: &str,
    flags: DISPATCH_FLAGS,
    mut arguments: Vec<Variant>,
    stop: Option<&AtomicBool>,
) -> Result<Variant, String> {
    let mut attempt = 0;

    loop {
        if stop.is_some_and(|stop| stop.load(Ordering::Relaxed)) {
            return Err(format!("{name}: not called, the batch had ended"));
        }

        match invoke_once(object, name, flags, &mut arguments) {
            Err(Failure::Busy) if attempt < BUSY_RETRIES => {
                attempt += 1;
                thread::sleep(BUSY_RETRY);
            }
            Err(Failure::Busy) => return Err(format!("{name}: Word stayed busy")),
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
