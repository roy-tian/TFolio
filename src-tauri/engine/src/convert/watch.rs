//! A batch's wait on the thread that automates Word, kept apart from COM so
//! every platform's tests can drive it with a stand-in worker.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, RecvTimeoutError, TryRecvError},
    },
    time::{Duration, Instant},
};

use super::BatchOutcome;

pub(crate) enum Report {
    /// The automating thread, which a call in flight is cancelled on.
    Ready(u32),
    /// Word could not be started: the batch moves on untried.
    Refused(String),
    File(Result<(), String>),
    Finished,
}

pub(crate) struct Limits {
    /// Word's own start, owed once, with the first file.
    pub(crate) start: Duration,
    pub(crate) file: Duration,
    /// What a cancelled call is given to answer.
    pub(crate) grace: Duration,
    /// What quitting is given once every file has answered; then it is left
    /// to finish on its own.
    pub(crate) quit: Duration,
    pub(crate) poll: Duration,
}

pub(crate) const STOPPED: &str = "stopped by the reader";
pub(crate) const LATE: &str = "did not finish in time";
pub(crate) const VANISHED: &str = "the automating thread ended before answering";

/// Reads the worker's reports until it finishes. A file past its time, or the
/// reader's Stop, cancels the call in flight (`cancel`, given the worker's
/// thread) and waits `grace` for what it answers; neither cancels a quit,
/// which only stops being waited on.
pub(crate) fn watch(
    heard: &Receiver<Report>,
    jobs: usize,
    limits: &Limits,
    cancelled: &dyn Fn() -> bool,
    stop: &AtomicBool,
    cancel: &dyn Fn(u32),
) -> BatchOutcome {
    let mut wait = Wait {
        jobs,
        limits,
        results: Vec::with_capacity(jobs),
        worker: None,
        deadline: Instant::now() + limits.start + limits.file,
        ended: None,
    };

    loop {
        if wait.ended.is_none() && cancelled() {
            // Answers already queued count first: a file Word finished before
            // the Stop leaves no call of its own to cancel, only a quit.
            loop {
                match heard.try_recv() {
                    Ok(report) => match wait.take(report, cancel) {
                        Flow::Wait => {}
                        Flow::Done => return wait.finish(),
                        Flow::Refused(error) => return BatchOutcome::Engine(error),
                    },
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return wait.finish(),
                }
            }

            if wait.answered() {
                break;
            }

            wait.end(STOPPED, stop, cancel);
        }

        let left = wait.deadline.saturating_duration_since(Instant::now());

        // What already arrived is read before the deadline is judged: an
        // answer queued at it would otherwise see the next file's call cancelled.
        match heard.recv_timeout(left.min(limits.poll)) {
            Ok(report) => match wait.take(report, cancel) {
                Flow::Wait => {}
                Flow::Done => break,
                Flow::Refused(error) => return BatchOutcome::Engine(error),
            },
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) if Instant::now() >= wait.deadline => {
                if wait.ended.is_some() || wait.answered() {
                    break;
                }

                wait.end(LATE, stop, cancel);
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
    }

    wait.finish()
}

struct Wait<'a> {
    jobs: usize,
    limits: &'a Limits,
    results: Vec<Result<(), String>>,
    worker: Option<u32>,
    deadline: Instant,
    /// Why files are left unanswered, once a Stop or an overrun ends the wait.
    ended: Option<&'static str>,
}

enum Flow {
    Wait,
    Done,
    Refused(String),
}

impl Wait<'_> {
    fn answered(&self) -> bool {
        self.results.len() >= self.jobs
    }

    fn take(&mut self, report: Report, cancel: &dyn Fn(u32)) -> Flow {
        match report {
            Report::Ready(thread) => {
                self.worker = Some(thread);

                // An end that came before the thread could name itself.
                if self.ended.is_some() && !self.answered() {
                    cancel(thread);
                }

                Flow::Wait
            }
            Report::Refused(error) => Flow::Refused(error),
            Report::File(result) => {
                self.results.push(result);

                if self.ended.is_none() {
                    let limit = if self.answered() {
                        self.limits.quit
                    } else {
                        self.limits.file
                    };

                    self.deadline = Instant::now() + limit;
                }

                Flow::Wait
            }
            Report::Finished => Flow::Done,
        }
    }

    fn end(&mut self, why: &'static str, stop: &AtomicBool, cancel: &dyn Fn(u32)) {
        self.ended = Some(why);

        // Cancelled before `stop` is raised: a worker that heard it first
        // could be in its quit when the cancel lands, leaving Word behind.
        if let Some(worker) = self.worker {
            cancel(worker);
        }

        stop.store(true, Ordering::Relaxed);
        self.deadline = Instant::now() + self.limits.grace;
    }

    fn finish(self) -> BatchOutcome {
        unanswered(self.results, self.jobs, self.ended.unwrap_or(VANISHED))
    }
}

/// Files a run never answered become refusals for the next engine, in order.
pub(crate) fn unanswered(
    mut results: Vec<Result<(), String>>,
    jobs: usize,
    reason: &str,
) -> BatchOutcome {
    results.truncate(jobs);

    while results.len() < jobs {
        results.push(Err(reason.into()));
    }

    BatchOutcome::Done(results)
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            mpsc, Arc, Mutex,
        },
        thread,
        time::{Duration, Instant},
    };

    use super::{watch, BatchOutcome, Limits, Report, LATE, STOPPED, VANISHED};

    /// Wide enough that a stand-in worker a loaded machine schedules late
    /// still answers inside them.
    const LIMITS: Limits = Limits {
        start: Duration::ZERO,
        file: Duration::from_secs(1),
        grace: Duration::from_secs(1),
        quit: Duration::from_millis(100),
        poll: Duration::from_millis(5),
    };

    /// Long past every limit above: a worker still here has been let go.
    const HANG: Duration = Duration::from_secs(3);

    fn results(outcome: BatchOutcome) -> Vec<Result<(), String>> {
        match outcome {
            BatchOutcome::Done(results) => results,
            BatchOutcome::Engine(error) => panic!("the batch should have run: {error}"),
        }
    }

    /// A worker that waits for its call to be cancelled, as Word's does, and
    /// the cancels the batch asked for.
    struct Canceller {
        asked: Mutex<Vec<u32>>,
        tell: Mutex<mpsc::Sender<()>>,
    }

    impl Canceller {
        fn new() -> (Self, mpsc::Receiver<()>) {
            let (tell, told) = mpsc::channel();

            (
                Self {
                    asked: Mutex::new(Vec::new()),
                    tell: Mutex::new(tell),
                },
                told,
            )
        }

        fn cancel(&self, thread: u32) {
            self.asked.lock().unwrap().push(thread);
            let _ = self.tell.lock().unwrap().send(());
        }

        fn asked(&self) -> Vec<u32> {
            self.asked.lock().unwrap().clone()
        }
    }

    #[test]
    fn reads_every_answer_already_queued_past_the_deadline() {
        let (reports, heard) = mpsc::channel();

        for report in [
            Report::Ready(1),
            Report::File(Ok(())),
            Report::File(Err("refused".into())),
            Report::Finished,
        ] {
            reports.send(report).unwrap();
        }

        let (canceller, _) = Canceller::new();
        let stop = AtomicBool::new(false);
        let already_late = Limits {
            file: Duration::ZERO,
            ..LIMITS
        };
        let outcome = watch(&heard, 2, &already_late, &|| false, &stop, &|thread| {
            canceller.cancel(thread)
        });

        assert_eq!(results(outcome), vec![Ok(()), Err("refused".into())]);
        assert!(canceller.asked().is_empty());
        assert!(!stop.load(Ordering::Relaxed));
    }

    #[test]
    fn a_refused_start_moves_the_batch_on() {
        let (reports, heard) = mpsc::channel();

        reports.send(Report::Ready(1)).unwrap();
        reports
            .send(Report::Refused("not registered".into()))
            .unwrap();

        let outcome = watch(
            &heard,
            1,
            &LIMITS,
            &|| false,
            &AtomicBool::new(false),
            &|_| {},
        );

        assert!(matches!(outcome, BatchOutcome::Engine(error) if error == "not registered"));
    }

    #[test]
    fn an_overrun_cancels_the_call_in_flight_and_keeps_its_answer() {
        let (reports, heard) = mpsc::channel();
        let (canceller, told) = Canceller::new();

        thread::spawn(move || {
            reports.send(Report::Ready(7)).unwrap();
            reports.send(Report::File(Ok(()))).unwrap();
            // The second file's call hangs until it is cancelled.
            told.recv().unwrap();
            reports.send(Report::File(Err("cancelled".into()))).unwrap();
        });

        let stop = AtomicBool::new(false);
        let outcome = watch(&heard, 3, &LIMITS, &|| false, &stop, &|thread| {
            canceller.cancel(thread)
        });

        assert_eq!(
            results(outcome),
            vec![Ok(()), Err("cancelled".into()), Err(LATE.into())]
        );
        assert_eq!(canceller.asked(), vec![7]);
        assert!(stop.load(Ordering::Relaxed));
    }

    #[test]
    fn the_call_is_cancelled_before_the_worker_hears_the_stop() {
        let (reports, heard) = mpsc::channel();
        let (canceller, told) = Canceller::new();

        thread::spawn(move || {
            reports.send(Report::Ready(5)).unwrap();
            told.recv().unwrap();
            reports.send(Report::File(Err("cancelled".into()))).unwrap();
        });

        let stop = AtomicBool::new(false);
        let raised_when_cancelled = Mutex::new(Vec::new());
        let outcome = watch(&heard, 1, &LIMITS, &|| false, &stop, &|thread| {
            raised_when_cancelled
                .lock()
                .unwrap()
                .push(stop.load(Ordering::Relaxed));
            canceller.cancel(thread);
        });

        // A worker that heard the stop first could be in its quit when the
        // cancel lands, and Word, never told to quit, would stay behind.
        assert_eq!(*raised_when_cancelled.lock().unwrap(), vec![false]);
        assert_eq!(results(outcome), vec![Err("cancelled".into())]);
        assert!(stop.load(Ordering::Relaxed));
    }

    #[test]
    fn a_stop_cancels_the_call_in_flight_without_waiting_on_word() {
        let (reports, heard) = mpsc::channel();
        let (canceller, told) = Canceller::new();
        let reader_stopped = Arc::new(AtomicBool::new(false));
        let stopping = Arc::clone(&reader_stopped);

        thread::spawn(move || {
            reports.send(Report::Ready(3)).unwrap();
            stopping.store(true, Ordering::Relaxed);
            told.recv().unwrap();
            reports.send(Report::File(Err("cancelled".into()))).unwrap();
            // A quit that never ends is not waited on.
            thread::sleep(HANG);
            let _ = reports.send(Report::Finished);
        });

        let stop = AtomicBool::new(false);
        let started = Instant::now();
        let outcome = watch(
            &heard,
            2,
            &LIMITS,
            &|| reader_stopped.load(Ordering::Relaxed),
            &stop,
            &|thread| canceller.cancel(thread),
        );

        assert_eq!(
            results(outcome),
            vec![Err("cancelled".into()), Err(STOPPED.into())]
        );
        assert_eq!(canceller.asked(), vec![3]);
        assert!(stop.load(Ordering::Relaxed));
        assert!(started.elapsed() < HANG);
    }

    #[test]
    fn a_slow_quit_is_left_to_finish_once_every_file_answered() {
        let (reports, heard) = mpsc::channel();

        thread::spawn(move || {
            reports.send(Report::Ready(1)).unwrap();
            reports.send(Report::File(Ok(()))).unwrap();
            reports.send(Report::File(Ok(()))).unwrap();
            thread::sleep(HANG);
            let _ = reports.send(Report::Finished);
        });

        let (canceller, _) = Canceller::new();
        let started = Instant::now();
        let outcome = watch(
            &heard,
            2,
            &LIMITS,
            &|| false,
            &AtomicBool::new(false),
            &|thread| canceller.cancel(thread),
        );

        assert_eq!(results(outcome), vec![Ok(()), Ok(())]);
        assert!(canceller.asked().is_empty(), "a quit is never cancelled");
        assert!(started.elapsed() < HANG);
    }

    #[test]
    fn a_stop_after_every_file_cancels_nothing() {
        let (reports, heard) = mpsc::channel();
        let reader_stopped = Arc::new(AtomicBool::new(false));
        let stopping = Arc::clone(&reader_stopped);

        thread::spawn(move || {
            reports.send(Report::Ready(1)).unwrap();
            reports.send(Report::File(Ok(()))).unwrap();
            stopping.store(true, Ordering::Relaxed);
            thread::sleep(HANG);
            let _ = reports.send(Report::Finished);
        });

        let (canceller, _) = Canceller::new();
        let started = Instant::now();
        let outcome = watch(
            &heard,
            1,
            &LIMITS,
            &|| reader_stopped.load(Ordering::Relaxed),
            &AtomicBool::new(false),
            &|thread| canceller.cancel(thread),
        );

        assert_eq!(results(outcome), vec![Ok(())]);
        assert!(canceller.asked().is_empty());
        assert!(started.elapsed() < HANG);
    }

    #[test]
    fn a_worker_gone_without_a_stop_leaves_its_files_unanswered() {
        let (reports, heard) = mpsc::channel();

        reports.send(Report::Ready(1)).unwrap();
        reports.send(Report::File(Ok(()))).unwrap();
        drop(reports);

        let outcome = watch(
            &heard,
            2,
            &LIMITS,
            &|| false,
            &AtomicBool::new(false),
            &|_| {},
        );

        assert_eq!(results(outcome), vec![Ok(()), Err(VANISHED.into())]);
    }
}
