import { invoke } from "@tauri-apps/api/core"

/** What the machine's administrator turned off (`src-tauri/src/policy.rs`),
    which also refuses the commands concerned. */
export type AdminPolicy = {
  disableDownloads: boolean
  disableUpdates: boolean
}

const UNMANAGED: AdminPolicy = { disableDownloads: false, disableUpdates: false }

let read: Promise<AdminPolicy> | undefined

export function isAdminPolicy(value: unknown): value is AdminPolicy {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AdminPolicy).disableDownloads === "boolean" &&
    typeof (value as AdminPolicy).disableUpdates === "boolean"
  )
}

/** Read once, as Rust reads it once per launch. An unreadable answer offers
    what Rust may still refuse, which the refusal then reports. */
export function readAdminPolicy(): Promise<AdminPolicy> {
  read ??= invoke<unknown>("admin_policy")
    .then((policy) => (isAdminPolicy(policy) ? policy : UNMANAGED))
    .catch(() => UNMANAGED)

  return read
}
