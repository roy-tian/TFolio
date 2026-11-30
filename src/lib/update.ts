import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { e2eOverride } from "@/lib/e2e"

/**
 * The whole check lives in `src-tauri/src/update.rs`: nothing here may name
 * a URL or file, and the backend's one status keeps every window agreed.
 */
export type AppUpdateStatus =
  | { state: "idle" }
  /** The administrator's `DisableUpdates` policy (`src-tauri/src/policy.rs`). */
  | { state: "managed" }
  | { state: "available"; version: string }
  | {
      state: "downloading"
      version: string
      received: number
      /** Null until the response says how much there is to receive. */
      total: number | null
    }
  | { state: "ready"; version: string }
  | { state: "failed"; version: string; error?: string }

/** Named in `src-tauri/src/update.rs` too; the two have to be changed together. */
const UPDATE_CHANGED_EVENT = "update://changed"
const MAX_ERROR_LENGTH = 200

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** The status crosses IPC, so it earns its type on the way in: a payload this
    version cannot place leaves the window on the one it is already showing. */
export function isAppUpdateStatus(value: unknown): value is AppUpdateStatus {
  if (!isRecord(value)) {
    return false
  }

  switch (value.state) {
    case "idle":
    case "managed":
      return true
    case "available":
    case "ready":
      return typeof value.version === "string"
    case "failed":
      return (
        typeof value.version === "string" &&
        (value.error === undefined || typeof value.error === "string")
      )
    case "downloading":
      return (
        typeof value.version === "string" &&
        typeof value.received === "number" &&
        (value.total === null || typeof value.total === "number")
      )
    default:
      return false
  }
}

/** A notice waved away stays away, until the update reaches a state the
    reader has not answered — which is news again. */
export function shouldShowUpdate(
  status: AppUpdateStatus,
  dismissedState: AppUpdateStatus["state"] | null,
): boolean {
  return (
    status.state !== "idle" &&
    status.state !== "managed" &&
    status.state !== dismissedState
  )
}

/** What this window has missed: the check runs before there is a page to hear
    it, so every window asks once and follows the event from then on. */
export async function readUpdateStatus(): Promise<AppUpdateStatus> {
  const status: unknown = await invoke("update_status")

  return isAppUpdateStatus(status) ? status : { state: "idle" }
}

export function watchUpdateStatus(
  onChange: (status: AppUpdateStatus) => void,
) {
  return listen<unknown>(UPDATE_CHANGED_EVENT, (event) => {
    if (isAppUpdateStatus(event.payload)) {
      onChange(event.payload)
    }
  })
}

export function downloadUpdate(): Promise<void> {
  const override = e2eOverride("downloadUpdate")
  if (override) {
    return override()
  }

  return invoke("download_update")
}

export function checkUpdates(): Promise<void> {
  const override = e2eOverride("checkUpdates")
  if (override) {
    return override()
  }

  return invoke("check_updates")
}

/** Normalizes an updater failure into a single-line diagnostic summary. */
export function formatUpdateError(error: unknown): string | null {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : null
  if (!raw) {
    return null
  }

  const compact = raw.replace(/\s+/g, " ").trim()
  if (compact.length === 0) {
    return null
  }

  return compact.length > MAX_ERROR_LENGTH
    ? `${compact.slice(0, MAX_ERROR_LENGTH - 1)}…`
    : compact
}

export function installUpdate(): Promise<void> {
  const override = e2eOverride("installUpdate")
  if (override) {
    return override()
  }

  return invoke("install_update")
}

export function openUpdateReleases(): Promise<void> {
  const override = e2eOverride("openUpdateReleases")
  if (override) {
    return override()
  }

  return invoke("open_update_releases")
}
