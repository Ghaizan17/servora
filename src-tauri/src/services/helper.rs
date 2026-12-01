//! Helper version / capability checks.
//!
//! The GUI and `servora-helper` are separate binaries, so after an update the
//! installed helper can be older than the plan format the GUI produces. Asking
//! the helper for its `plan-api` version turns that into a clear message instead
//! of "unknown variant" from serde.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tokio::process::Command;

use crate::error::{AppError, AppResult};
use crate::services::logging;

/// Plan format the GUI emits.
pub const REQUIRED_PLAN_API: u32 = 4;

/// Where the helper is installed for production.
pub const INSTALLED_HELPER: &str = "/usr/libexec/servora-helper";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperStatus {
    pub path: String,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub plan_api: u32,
    pub required_plan_api: u32,
    /// True when the helper refuses plans this build produces.
    pub outdated: bool,
    /// Helper binary shipped next to the running GUI (development builds).
    pub bundled_path: Option<String>,
    pub can_update: bool,
}

impl HelperStatus {
    fn missing(path: &Path) -> Self {
        Self {
            path: path.display().to_string(),
            installed: false,
            installed_version: None,
            plan_api: 0,
            required_plan_api: REQUIRED_PLAN_API,
            outdated: true,
            bundled_path: bundled_helper().map(|path| path.display().to_string()),
            can_update: bundled_helper().is_some(),
        }
    }
}

/// `servora-helper --version` next to the running GUI (`target/debug` in dev).
pub fn bundled_helper() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let candidate = exe.parent()?.join("servora-helper");
    candidate.is_file().then_some(candidate)
}

/// Parse `servora-helper 0.1.4 plan-api=2`.
pub fn parse_version_output(text: &str) -> (Option<String>, u32) {
    let mut version = None;
    let mut plan_api = 1;
    for line in text.lines() {
        for token in line.split_whitespace() {
            if let Some(value) = token.strip_prefix("plan-api=") {
                plan_api = value.parse().unwrap_or(1);
            }
        }
        let words: Vec<&str> = line.split_whitespace().collect();
        if version.is_none() && words.first() == Some(&"servora-helper") {
            version = words.get(1).map(|value| value.to_string());
        }
    }
    (version, plan_api)
}

/// Read the installed helper's version by asking it.
pub fn status() -> HelperStatus {
    let path = PathBuf::from(INSTALLED_HELPER);
    if !path.is_file() {
        return HelperStatus::missing(&path);
    }

    let output = std::process::Command::new(&path).arg("--version").output();
    let (installed_version, plan_api) = match output {
        Ok(output) => parse_version_output(&String::from_utf8_lossy(&output.stdout)),
        Err(error) => {
            logging::warn(&format!(
                "could not ask {INSTALLED_HELPER} for its version: {error}"
            ));
            (None, 0)
        }
    };

    let bundled = bundled_helper();
    HelperStatus {
        path: path.display().to_string(),
        installed: true,
        installed_version,
        plan_api,
        required_plan_api: REQUIRED_PLAN_API,
        outdated: plan_api < REQUIRED_PLAN_API,
        bundled_path: bundled.as_ref().map(|path| path.display().to_string()),
        can_update: bundled.is_some(),
    }
}

/// Replace the installed helper with the one shipped next to the GUI.
///
/// Runs `/usr/bin/install` through pkexec, so Polkit asks for authorization; the
/// source is the helper that belongs to this build and the destination is fixed.
pub async fn update() -> AppResult<HelperStatus> {
    let source = bundled_helper().ok_or_else(|| {
        AppError::from(servora_core::CoreError::Unsupported(
            "this build does not ship a helper binary next to the application; install Servora from its package instead"
                .to_string(),
        ))
    })?;
    if !source.is_file() {
        return Err(AppError::from(servora_core::CoreError::NotFound(
            source.display().to_string(),
        )));
    }

    logging::info(&format!(
        "installing {} as {INSTALLED_HELPER}",
        source.display()
    ));

    let mut child = Command::new("pkexec")
        .arg("/usr/bin/install")
        .arg("-m")
        .arg("0755")
        .arg(&source)
        .arg(INSTALLED_HELPER)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            AppError::from(servora_core::CoreError::HelperFailed(format!(
                "could not start pkexec: {error}"
            )))
        })?;

    let output = tokio::time::timeout(Duration::from_secs(120), child.wait_with_output())
        .await
        .map_err(|_| AppError::OperationTimeout("updating the helper".into()))?
        .map_err(|error| {
            AppError::from(servora_core::CoreError::HelperFailed(format!(
                "the helper update could not be waited for: {error}"
            )))
        })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let code = output.status.code();
        if code == Some(126) {
            return Err(AppError::AuthorizationCancelled("helper update".into()));
        }
        if code == Some(127) {
            return Err(AppError::PermissionDenied("helper update".into()));
        }
        return Err(AppError::from(servora_core::CoreError::HelperFailed(
            if stderr.is_empty() {
                "install exited with an error".to_string()
            } else {
                stderr
            },
        )));
    }

    logging::info("helper updated");
    Ok(status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_output_is_parsed() {
        assert_eq!(
            parse_version_output("servora-helper 0.1.4 plan-api=2\n"),
            (Some("0.1.4".to_string()), 2)
        );
        // Helpers that predate `plan-api` report only a version.
        assert_eq!(
            parse_version_output("servora-helper 0.1.4\n"),
            (Some("0.1.4".to_string()), 1)
        );
        assert_eq!(parse_version_output(""), (None, 1));
    }

    #[test]
    fn an_old_helper_is_reported_as_outdated() {
        let (_, plan_api) = parse_version_output("servora-helper 0.1.4\n");
        assert!(plan_api < REQUIRED_PLAN_API);
    }
}
