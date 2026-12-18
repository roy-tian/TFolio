//! Process-wide updates, checked at startup and when About opens. Checks,
//! downloads and installs share a gate so a recheck cannot replace an active
//! installer. Commands take no endpoint, key or file from the WebView.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use base64::Engine as _;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::policy::AdminPolicy;

/// Named on both sides of the boundary; the two have to be changed together.
pub const UPDATE_CHANGED_EVENT: &str = "update://changed";

const NOT_READY_ERROR: &str = "tfolio:update-not-ready";
const DEBUG_BUILD_ERROR: &str = "tfolio:update-not-installable";
const NO_CACHE_ERROR: &str = "tfolio:update-no-cache-directory";
const UNVERIFIED_ERROR: &str = "tfolio:update-package-unverified";
const MANAGED_ERROR: &str = "tfolio:update-managed";

/// Read whole to be verified; nothing on disk is to be trusted about its length.
const MAX_PACKAGE_BYTES: u64 = 512 << 20;

/// Cache, not the data directory beside `settings.toml`: the installer is large
/// and disposable, and everything there is small, kept, and theirs to edit.
const UPDATES_DIRECTORY: &str = "updates";

/// Fixed rather than taken from the release. The only name on offer comes from
/// the feed, and a name off the network has no business shaping a path.
const PACKAGE_FILE_NAME: &str = "pending";
const SIGNATURE_FILE_NAME: &str = "pending.json";

const UNMEASURED_STEP_BYTES: u64 = 1 << 20;

/// One initial attempt plus four retries: GitHub release connections can stall
/// with zero bytes on an unhealthy edge IP and succeed on a fresh connection.
const MAX_NETWORK_ATTEMPTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_TIMEOUT: Duration = Duration::from_secs(20);
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const RETRY_BASE_DELAY: Duration = Duration::from_secs(1);

/// Compiled-in fallback page for manual downloads; no command accepts a URL
/// from the WebView.
const RELEASES_URL: &str = "https://github.com/roy-tian/TFolio/releases/latest";

/// The same executable ships in both installers. NSIS installs for the current
/// user, but MSI needs to be able to request elevation, which quiet mode prevents.
pub fn configure_install_mode(config: &mut tauri::Config, bundle: Option<BundleType>) {
    let mode = match bundle {
        Some(BundleType::Nsis) => "quiet",
        Some(BundleType::Msi) => "passive",
        _ => return,
    };
    if let Some(updater) = config.plugins.0.get_mut("updater") {
        updater["windows"]["installMode"] = mode.into();
    }
}

/// The last known offer, in the shape `src/lib/update.ts` reads. A failed check
/// keeps it; About reports that request's error without discarding an installer.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum UpdateStatus {
    #[default]
    Idle,
    /// The administrator's `DisableUpdates` policy: nothing is checked for.
    Managed,
    Available {
        version: String,
    },
    Downloading {
        version: String,
        received: u64,
        total: Option<u64>,
    },
    Ready {
        version: String,
    },
    Failed {
        version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

/// The signature this run's own fetch of the feed named for the bytes. No
/// version is kept: disk's word could pass a signed older release off as new.
#[derive(Clone, Deserialize, Serialize)]
struct Package {
    signature: String,
}

#[derive(Default)]
pub struct UpdateState {
    status: Mutex<UpdateStatus>,
    /// What the check found. Kept past the download as well: installing needs
    /// the same handle that verified the bytes.
    pending: Mutex<Option<Update>>,
    package: Mutex<Option<Package>>,
    /// A recheck must not replace the feed signature while its installer is
    /// being downloaded, verified or handed to the platform.
    operation: tauri::async_runtime::Mutex<()>,
    /// Concurrent callers wait for the active check's result, including errors.
    check_error: tauri::async_runtime::Mutex<Option<String>>,
}

impl UpdateState {
    async fn run_check(
        &self,
        check: impl std::future::Future<Output = Result<(), String>>,
    ) -> Result<(), String> {
        let mut error = match self.check_error.try_lock() {
            Ok(error) => error,
            Err(_) => return self.check_error.lock().await.clone().map_or(Ok(()), Err),
        };
        let Ok(_operation) = self.operation.try_lock() else {
            return Ok(());
        };

        let result = check.await;
        *error = result.as_ref().err().cloned();
        result
    }

    fn publish(&self, app: &AppHandle, status: UpdateStatus) {
        if let Ok(mut current) = self.status.lock() {
            *current = status.clone();
        }

        let _ = app.emit(UPDATE_CHANGED_EVENT, status);
    }

    fn snapshot(&self) -> UpdateStatus {
        self.status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_default()
    }

    fn pending(&self) -> Option<Update> {
        self.pending.lock().ok().and_then(|pending| pending.clone())
    }
}

fn updates_directory(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_cache_dir()
        .ok()
        .map(|directory| directory.join(UPDATES_DIRECTORY))
}

/// Read out of the embedded configuration: compiled in, so nothing on the
/// machine can aim the check at a key of its own.
fn release_key(app: &AppHandle) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")?
        .get("pubkey")?
        .as_str()
        .map(str::to_string)
}

/// Both the key and the signature reach this app base64-wrapped around the text
/// of a minisign file, which is how the plugin's own check unwraps them too.
fn unwrap_base64(value: &str) -> Option<String> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(value)
        .ok()?;

    String::from_utf8(decoded).ok()
}

fn verify(bytes: &[u8], signature: &str, key: &str) -> Result<(), String> {
    let key = unwrap_base64(key).and_then(|key| PublicKey::decode(&key).ok());
    let signature =
        unwrap_base64(signature).and_then(|signature| Signature::decode(&signature).ok());

    let (Some(key), Some(signature)) = (key, signature) else {
        return Err(UNVERIFIED_ERROR.into());
    };

    key.verify(bytes, &signature, true)
        .map_err(|_| UNVERIFIED_ERROR.to_string())
}

fn discard_package(app: &AppHandle) {
    if let Some(directory) = updates_directory(app) {
        let _ = fs::remove_dir_all(directory);
    }
}

#[cfg_attr(feature = "e2e", allow(dead_code))]
fn saved_package(app: &AppHandle) -> Option<Package> {
    let sidecar = updates_directory(app)?.join(SIGNATURE_FILE_NAME);
    let contents = fs::read_to_string(sidecar).ok()?;

    serde_json::from_str(&contents).ok()
}

/// Created owner-only from the first moment: chmod after the fact would leave a
/// umask window on a file later handed to an installer with more rights.
#[cfg(unix)]
fn write_privately(directory: &Path, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::{
        io::Write,
        os::unix::fs::{OpenOptionsExt, PermissionsExt},
    };

    let _ = fs::set_permissions(directory, fs::Permissions::from_mode(0o700));
    // Removed first, because `mode` applies only to a file this call creates:
    // an existing one would keep whatever permissions it already had.
    let _ = fs::remove_file(path);

    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?
        .write_all(bytes)
}

#[cfg(not(unix))]
fn write_privately(_directory: &Path, path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::write(path, bytes)
}

fn store_package(app: &AppHandle, bytes: &[u8], package: &Package) -> Result<(), String> {
    let directory = updates_directory(app).ok_or(NO_CACHE_ERROR)?;
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;

    let path = directory.join(PACKAGE_FILE_NAME);
    write_privately(&directory, &path, bytes).map_err(|error| error.to_string())?;

    let sidecar = serde_json::to_string(package).map_err(|error| error.to_string())?;
    fs::write(directory.join(SIGNATURE_FILE_NAME), sidecar).map_err(|error| error.to_string())
}

fn read_package(app: &AppHandle, package: &Package) -> Result<Vec<u8>, String> {
    let (Some(directory), Some(key)) = (updates_directory(app), release_key(app)) else {
        return Err(NOT_READY_ERROR.into());
    };

    let path = directory.join(PACKAGE_FILE_NAME);
    let length = fs::metadata(&path)
        .map_err(|error| error.to_string())?
        .len();

    if length > MAX_PACKAGE_BYTES {
        return Err(UNVERIFIED_ERROR.into());
    }

    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    verify(&bytes, &package.signature, &key)?;

    Ok(bytes)
}

/// In the background: opening a file must not wait on the network. Never called
/// in the GUI build, which makes no request of its own.
#[cfg_attr(feature = "e2e", allow(dead_code))]
pub fn check_in_background(app: &AppHandle) {
    if updates_managed(app) {
        return;
    }

    let app = app.clone();

    tauri::async_runtime::spawn(async move {
        let _ = check_updates(app).await;
    });
}

/// About may ask again after the startup check. A check already in flight is
/// shared; opening About while downloading/installing keeps that operation.
#[tauri::command]
pub async fn check_updates(app: AppHandle) -> Result<(), String> {
    if cfg!(feature = "e2e") || updates_managed(&app) {
        return Ok(());
    }

    let state = app.state::<UpdateState>();
    state.run_check(check_release(&app, &state)).await
}

fn updates_managed(app: &AppHandle) -> bool {
    app.try_state::<AdminPolicy>()
        .is_some_and(|policy| policy.disable_updates)
}

fn refuse_if_managed(app: &AppHandle) -> Result<(), String> {
    if updates_managed(app) {
        Err(MANAGED_ERROR.into())
    } else {
        Ok(())
    }
}

fn is_retryable_error(error: &tauri_plugin_updater::Error) -> bool {
    matches!(
        error,
        tauri_plugin_updater::Error::Reqwest(_)
            | tauri_plugin_updater::Error::Network(_)
            // The updater plugin maps non-2xx manifest responses (e.g. 502/503) to this.
            | tauri_plugin_updater::Error::ReleaseNotFound
            | tauri_plugin_updater::Error::Io(_)
    )
}

fn retry_delay(attempt: usize) -> Duration {
    let shift = u32::try_from(attempt.saturating_sub(1)).unwrap_or(u32::MAX);
    RETRY_BASE_DELAY.saturating_mul(1_u32.checked_shl(shift).unwrap_or(u32::MAX))
}

async fn pause(delay: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(delay)).await;
}

async fn retry_network<T, E, Op, Fut, Retryable, Sleep, SleepFut>(
    mut operation: Op,
    is_retryable: Retryable,
    mut sleep: Sleep,
) -> Result<T, E>
where
    Op: FnMut(usize) -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
    Retryable: Fn(&E) -> bool,
    Sleep: FnMut(Duration) -> SleepFut,
    SleepFut: std::future::Future<Output = ()>,
{
    let mut attempt = 1;
    loop {
        match operation(attempt).await {
            Ok(value) => return Ok(value),
            Err(error) if attempt < MAX_NETWORK_ATTEMPTS && is_retryable(&error) => {
                sleep(retry_delay(attempt)).await;
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

async fn check_release(app: &AppHandle, state: &UpdateState) -> Result<(), String> {
    // Read before the request and judged after it: what an earlier run left
    // behind counts only if this run is offered the very same bytes.
    let saved = saved_package(app);
    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        // Applied to both manifest checks and package downloads; `timeout`
        // above applies only to `check`, so downloads still have no total cap
        // while stalled connections still time out and retry.
        .configure_client(|client| {
            client
                .connect_timeout(CONNECT_TIMEOUT)
                .read_timeout(READ_TIMEOUT)
        })
        .build()
        .map_err(|error| error.to_string())?;

    let update = match retry_network(|_| updater.check(), is_retryable_error, pause).await {
        Ok(Some(update)) => update,
        // Nothing newer, so a saved installer is for a release this one is
        // already past — most likely the one it installed.
        Ok(None) => {
            discard_package(app);
            if let Ok(mut pending) = state.pending.lock() {
                *pending = None;
            }
            if let Ok(mut package) = state.package.lock() {
                *package = None;
            }
            state.publish(app, UpdateStatus::Idle);
            return Ok(());
        }
        // No answer is not an answer about the saved package either, so it
        // stays where it is for the next run to ask about.
        Err(error) => return Err(error.to_string()),
    };

    let version = update.version.clone();
    // The feed's own signature for this release, fetched this run: the saved
    // copy is measured against it, never against anything the disk says.
    let offered = update.signature.clone();

    if let Ok(mut pending) = state.pending.lock() {
        *pending = Some(update);
    }

    // Off the async runtime: the reread is a whole-file read, and every
    // command issued while the workspace loads shares those worker threads.
    let restored = match saved.filter(|package| package.signature == offered) {
        Some(package) => {
            let verifier = app.clone();
            let candidate = package.clone();

            tauri::async_runtime::spawn_blocking(move || {
                read_package(&verifier, &candidate).is_ok()
            })
            .await
            .unwrap_or(false)
            .then_some(package)
        }
        None => None,
    };

    let status = match restored {
        Some(package) => {
            if let Ok(mut held) = state.package.lock() {
                *held = Some(package);
            }

            UpdateStatus::Ready { version }
        }
        None => {
            if let Ok(mut held) = state.package.lock() {
                *held = None;
            }
            discard_package(app);
            UpdateStatus::Available { version }
        }
    };

    state.publish(app, status);
    Ok(())
}

/// The check runs before there is a page to hear it, so a window asks once on
/// load and then follows [`UPDATE_CHANGED_EVENT`].
#[tauri::command]
pub async fn update_status(
    state: State<'_, UpdateState>,
    policy: State<'_, AdminPolicy>,
) -> Result<UpdateStatus, String> {
    if policy.disable_updates {
        return Ok(UpdateStatus::Managed);
    }

    Ok(state.snapshot())
}

/// Writes the signature beside the bytes, so a run that ends before the install
/// does not throw the download away.
#[tauri::command]
pub async fn download_update(app: AppHandle) -> Result<(), String> {
    refuse_if_managed(&app)?;

    let state = app.state::<UpdateState>();

    // Wait for an in-flight check before choosing the release to download.
    // A second download finds the first one's saved package after this gate.
    let _operation = state.operation.lock().await;
    if state.package.lock().is_ok_and(|package| package.is_some()) {
        return Ok(());
    }

    let Some(update) = state.pending() else {
        return Ok(());
    };

    let version = update.version.clone();
    let downloaded = retry_network(
        |_| {
            state.publish(
                &app,
                UpdateStatus::Downloading {
                    version: version.clone(),
                    received: 0,
                    total: None,
                },
            );

            let progress_app = app.clone();
            let progress_version = version.clone();
            let mut received = 0_u64;
            // No step announced yet, so the first chunk always reports — that is the
            // one carrying the length the bar needs to become determinate.
            let mut announced = u64::MAX;

            update.download(
                move |chunk, total| {
                    received = received.saturating_add(chunk as u64);
                    let step = total
                        .filter(|length| *length > 0)
                        .map_or(received / UNMEASURED_STEP_BYTES, |length| {
                            received.saturating_mul(100) / length
                        });

                    // A chunk is a few kilobytes; only a change the reader could
                    // see is worth waking every window for.
                    if step == announced {
                        return;
                    }

                    announced = step;
                    progress_app.state::<UpdateState>().publish(
                        &progress_app,
                        UpdateStatus::Downloading {
                            version: progress_version.clone(),
                            received,
                            total,
                        },
                    );
                },
                || {},
            )
        },
        is_retryable_error,
        pause,
    )
    .await;

    let bytes = match downloaded {
        Ok(bytes) => bytes,
        Err(error) => {
            let message = error.to_string();
            state.publish(
                &app,
                UpdateStatus::Failed {
                    version,
                    error: Some(message.clone()),
                },
            );
            return Err(message);
        }
    };

    let package = Package {
        signature: update.signature.clone(),
    };
    if let Err(error) = store_package(&app, &bytes, &package) {
        state.publish(
            &app,
            UpdateStatus::Failed {
                version,
                error: Some(error.clone()),
            },
        );
        return Err(error);
    }

    let held = state
        .package
        .lock()
        .map(|mut held| *held = Some(package))
        .is_ok();

    state.publish(
        &app,
        if held {
            UpdateStatus::Ready { version }
        } else {
            UpdateStatus::Failed {
                version,
                error: None,
            }
        },
    );

    Ok(())
}

/// Opens the compiled-in releases page in the OS browser as a manual fallback
/// when checking or downloading an update fails.
#[tauri::command]
pub async fn open_update_releases(app: AppHandle) -> Result<(), String> {
    if cfg!(feature = "e2e") {
        return Ok(());
    }

    refuse_if_managed(&app)?;

    tauri::async_runtime::spawn_blocking(|| {
        tauri_plugin_opener::open_url(RELEASES_URL, None::<&str>).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("open releases task failed: {error}"))?
}

/// Installing restarts the process: everything every window has not written is
/// gone, which is why the button that reaches this asks first.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    // Nothing in `target/` carries the bundle type the bundler patches in, so the
    // plugin would fall back to replacing this running binary with the release's bytes.
    if cfg!(debug_assertions) {
        return Err(DEBUG_BUILD_ERROR.into());
    }

    refuse_if_managed(&app)?;

    let state = app.state::<UpdateState>();

    let _operation = state.operation.lock().await;
    install_verified_package(&app).await
}

async fn install_verified_package(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<UpdateState>();
    let held = state
        .package
        .lock()
        .ok()
        .and_then(|package| package.clone());

    let (Some(update), Some(package)) = (state.pending(), held) else {
        return Err(NOT_READY_ERROR.into());
    };

    // Both steps block and neither is quick; neither may hold an async worker
    // the rest of the app shares.
    let verifier = app.clone();
    let candidate = package.clone();
    let read = tauri::async_runtime::spawn_blocking(move || read_package(&verifier, &candidate))
        .await
        .map_err(|error| format!("update verification task failed: {error}"))?;

    let bytes = match read {
        Ok(bytes) => bytes,
        Err(error) => {
            // A file that no longer answers to its signature is not an installer
            // any more; drop it so the next press fetches the release again.
            discard_package(app);
            if let Ok(mut held) = state.package.lock() {
                *held = None;
            }

            state.publish(
                app,
                UpdateStatus::Failed {
                    version: update.version.clone(),
                    error: Some(error.clone()),
                },
            );

            return Err(error);
        }
    };

    // Left where it is on a refusal: a second press should install what is
    // already downloaded rather than fetch it again.
    let installed = tauri::async_runtime::spawn_blocking(move || {
        update.install(&bytes).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("update install task failed: {error}"))?;

    installed?;

    // The single-instance guard still holds the name `restart`'s replacement
    // will ask for; released here, on exactly the platforms that took it.
    #[cfg(all(not(feature = "e2e"), any(target_os = "linux", target_os = "windows")))]
    tauri_plugin_single_instance::destroy(app);

    // Windows hands off to its own installer and never comes back here.
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::Cell,
        future::{poll_fn, Future},
        pin::pin,
        task::{Context, Poll, Waker},
    };

    #[test]
    fn only_per_user_windows_updates_are_silent() {
        let windows: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        assert_eq!(
            windows["bundle"]["windows"]["nsis"]["installMode"],
            "currentUser"
        );

        let mut config = tauri::Config::default();
        let base: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        config.plugins = serde_json::from_value(base["plugins"].clone()).unwrap();
        let original = config.plugins.0["updater"].clone();
        configure_install_mode(&mut config, None);
        configure_install_mode(&mut config, Some(BundleType::AppImage));
        assert_eq!(config.plugins.0["updater"], original);

        let mut args = |bundle| {
            configure_install_mode(&mut config, Some(bundle));
            let updater: tauri_plugin_updater::Config =
                serde_json::from_value(config.plugins.0["updater"].clone()).unwrap();
            updater.windows.unwrap().install_mode
        };
        assert_eq!(args(BundleType::Nsis).nsis_args(), &["/S"]);
        assert_eq!(args(BundleType::Msi).msiexec_args(), &["/passive"]);
    }

    fn assert_shared_check(state: &UpdateState, outcome: Result<(), String>) {
        let finished = Cell::new(false);
        let mut context = Context::from_waker(Waker::noop());
        let mut first = pin!(state.run_check(poll_fn(|_| {
            if finished.get() {
                Poll::Ready(outcome.clone())
            } else {
                Poll::Pending
            }
        })));
        assert!(first.as_mut().poll(&mut context).is_pending());

        let mut second =
            pin!(state
                .run_check(async { panic!("a concurrent caller must share the active check") }));
        assert!(second.as_mut().poll(&mut context).is_pending());

        finished.set(true);
        assert_eq!(
            first.as_mut().poll(&mut context),
            Poll::Ready(outcome.clone())
        );
        assert_eq!(
            second.as_mut().poll(&mut context),
            Poll::Ready(outcome.clone())
        );
    }

    #[test]
    fn concurrent_checks_wait_for_and_share_success_or_failure() {
        let state = UpdateState::default();
        assert_shared_check(&state, Ok(()));
        assert_shared_check(&state, Err("offline".into()));
        // A later visit retries and clears the previous error on success.
        assert_shared_check(&state, Ok(()));
    }

    #[test]
    fn checking_does_not_interrupt_a_download_or_install() {
        let state = UpdateState::default();
        let _operation = state.operation.try_lock().unwrap();
        let mut check = pin!(
            state.run_check(async { panic!("checking must not replace an active installer") })
        );
        let mut context = Context::from_waker(Waker::noop());
        assert_eq!(check.as_mut().poll(&mut context), Poll::Ready(Ok(())));
    }

    /// Read as the frontend reads it, so this pins the wire names rather than
    /// the variants they are spelled from.
    fn wire(status: UpdateStatus) -> serde_json::Value {
        serde_json::to_value(status).expect("a status should serialize")
    }

    #[test]
    fn a_quiet_run_says_only_that_it_is_idle() {
        assert_eq!(
            wire(UpdateStatus::default()),
            serde_json::json!({"state": "idle"})
        );
    }

    #[test]
    fn a_managed_machine_says_only_that() {
        assert_eq!(
            wire(UpdateStatus::Managed),
            serde_json::json!({"state": "managed"})
        );
    }

    #[test]
    fn every_step_carries_the_version_under_its_own_state() {
        assert_eq!(
            wire(UpdateStatus::Available {
                version: "1.2.3".into()
            }),
            serde_json::json!({"state": "available", "version": "1.2.3"})
        );
        assert_eq!(
            wire(UpdateStatus::Ready {
                version: "1.2.3".into()
            }),
            serde_json::json!({"state": "ready", "version": "1.2.3"})
        );
        assert_eq!(
            wire(UpdateStatus::Failed {
                version: "1.2.3".into(),
                error: None,
            }),
            serde_json::json!({"state": "failed", "version": "1.2.3"})
        );
        assert_eq!(
            wire(UpdateStatus::Failed {
                version: "1.2.3".into(),
                error: Some("timed out".into()),
            }),
            serde_json::json!({"state": "failed", "version": "1.2.3", "error": "timed out"})
        );
    }

    /// The real release key, and a real signature over `PACKAGE` — the check a
    /// saved installer actually faces, not a stand-in for it.
    const RELEASE_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEE5RkU3Q0IwMkFBMUJFMzcKUldRM3ZxRXFzSHorcVZXYXc1SFYxbDNDNnhqL3ZHcDlQZVhlSUUrUHQ2VDM3ZDk2aHlQc2MwRSsK";
    const PACKAGE: &[u8] = b"an installer";
    const PACKAGE_SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRM3ZxRXFzSHorcWJiS29zaVNWZVcxdUs5WGhLUWFTaWFlZ2s3VDFYVXdmeEF3SzB0ZUZvaC95bER4Njhid01wVnhYaVhHVlc3QjVNaldMSGVmRzZlclkrMzBvWXl4Z2dzPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzg4OTc3NzYxCWZpbGU6YmxvYgpZUU9lY3ZXaDFCbnFNVk4yZHhzUGdSc3FCTnNySHRMZFFhcnpkOUV4cVNUUThhcTdYUHpjNHdNK0FyZzJhQkFaeld0TjZiWExZSzVDMHpyMW5ZeFVCdz09Cg==";

    #[test]
    fn a_saved_package_answers_to_the_release_key() {
        assert_eq!(verify(PACKAGE, PACKAGE_SIGNATURE, RELEASE_KEY), Ok(()));
    }

    /// The one check between a swapped file and an installer that may be
    /// running as root.
    #[test]
    fn a_saved_package_edited_after_the_download_is_refused() {
        assert_eq!(
            verify(b"something else", PACKAGE_SIGNATURE, RELEASE_KEY),
            Err(UNVERIFIED_ERROR.to_string())
        );
    }

    #[test]
    fn a_package_with_nothing_readable_behind_it_is_refused() {
        assert_eq!(
            verify(PACKAGE, "not base64 at all", RELEASE_KEY),
            Err(UNVERIFIED_ERROR.to_string())
        );
    }

    #[test]
    fn a_download_of_unannounced_length_leaves_its_total_out() {
        assert_eq!(
            wire(UpdateStatus::Downloading {
                version: "1.2.3".into(),
                received: 4096,
                total: None,
            }),
            serde_json::json!({
                "state": "downloading", "version": "1.2.3", "received": 4096, "total": null
            })
        );
    }

    fn poll_ready<F: Future>(future: F) -> F::Output {
        let mut context = Context::from_waker(Waker::noop());
        match pin!(future).poll(&mut context) {
            Poll::Ready(output) => output,
            Poll::Pending => panic!("test future should resolve immediately"),
        }
    }

    #[test]
    fn network_retries_four_times_and_succeeds_on_the_fifth_attempt() {
        let mut attempts = 0;
        let mut delays = Vec::new();
        let outcome = poll_ready(retry_network(
            |attempt| {
                attempts += 1;
                std::future::ready(if attempt < MAX_NETWORK_ATTEMPTS {
                    Err("timeout")
                } else {
                    Ok("ok")
                })
            },
            |_| true,
            |delay| {
                delays.push(delay);
                std::future::ready(())
            },
        ));

        assert_eq!(outcome, Ok("ok"));
        assert_eq!(attempts, 5);
        assert_eq!(
            delays,
            vec![
                Duration::from_secs(1),
                Duration::from_secs(2),
                Duration::from_secs(4),
                Duration::from_secs(8),
            ]
        );
    }

    #[test]
    fn network_stops_after_five_failed_attempts() {
        let mut attempts = 0;
        let mut delays = Vec::new();
        let outcome: Result<(), usize> = poll_ready(retry_network(
            |attempt| {
                attempts += 1;
                std::future::ready(Err(attempt))
            },
            |_| true,
            |delay| {
                delays.push(delay);
                std::future::ready(())
            },
        ));

        assert_eq!(outcome, Err(5));
        assert_eq!(attempts, 5);
        assert_eq!(delays.len(), 4);
    }

    #[test]
    fn non_retryable_errors_stop_on_the_first_attempt() {
        let mut attempts = 0;
        let mut delays = Vec::new();
        let outcome: Result<(), tauri_plugin_updater::Error> = poll_ready(retry_network(
            |_| {
                attempts += 1;
                std::future::ready(Err(tauri_plugin_updater::Error::TargetNotFound(
                    "windows-x86_64".into(),
                )))
            },
            is_retryable_error,
            |delay| {
                delays.push(delay);
                std::future::ready(())
            },
        ));

        assert!(matches!(
            outcome,
            Err(tauri_plugin_updater::Error::TargetNotFound(_))
        ));
        assert_eq!(attempts, 1);
        assert!(delays.is_empty());
        assert!(is_retryable_error(
            &tauri_plugin_updater::Error::ReleaseNotFound
        ));
        assert!(is_retryable_error(&tauri_plugin_updater::Error::Network(
            "503".into()
        )));
        assert!(is_retryable_error(&tauri_plugin_updater::Error::Io(
            std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out")
        )));
    }
}
