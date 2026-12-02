//! What a machine's administrator turns off, read once per launch from
//! `HKLM\SOFTWARE\Policies\TFolio` (DWORD values, non-zero meaning off), where
//! a reader without administrator rights cannot change it. A policy only turns
//! something off, and the commands it governs refuse in Rust: none approves a
//! path or names an address.

use serde::Serialize;
use tauri::State;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminPolicy {
    /// No release is checked for, downloaded or installed.
    pub disable_updates: bool,
    /// No font is fetched from the network.
    pub disable_downloads: bool,
}

impl AdminPolicy {
    pub fn load() -> Self {
        #[cfg(target_os = "windows")]
        {
            let Ok(key) = windows_registry::LOCAL_MACHINE.open(r"SOFTWARE\Policies\TFolio") else {
                return Self::default();
            };

            // Read wide so a QWORD past `u32` still counts as non-zero.
            Self::from_values(|name| key.get_u64(name).ok())
        }

        #[cfg(not(target_os = "windows"))]
        {
            Self::default()
        }
    }

    #[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
    fn from_values(value: impl Fn(&str) -> Option<u64>) -> Self {
        let off = |name: &str| value(name).is_some_and(|value| value != 0);

        Self {
            disable_updates: off("DisableUpdates"),
            disable_downloads: off("DisableDownloads"),
        }
    }
}

#[tauri::command]
pub fn admin_policy(policy: State<'_, AdminPolicy>) -> AdminPolicy {
    *policy
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_non_zero_value_turns_a_feature_off() {
        let policy = AdminPolicy::from_values(|name| match name {
            "DisableUpdates" => Some(1),
            "DisableDownloads" => Some(0),
            _ => None,
        });

        assert!(policy.disable_updates);
        assert!(!policy.disable_downloads);
        assert_eq!(AdminPolicy::from_values(|_| None), AdminPolicy::default());
    }

    #[test]
    fn the_wire_names_are_the_frontend_s() {
        let policy = AdminPolicy {
            disable_updates: true,
            disable_downloads: false,
        };

        assert_eq!(
            serde_json::to_value(policy).expect("a policy should serialize"),
            serde_json::json!({"disableUpdates": true, "disableDownloads": false})
        );
    }
}
