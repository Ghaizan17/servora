//! Progress streaming from the privileged helper to the window.
//!
//! The helper writes `servora-progress:<json>` lines on stderr while it runs a
//! plan (`servora_core::plan::StepProgress`). Those lines are forwarded to the
//! UI as `servora://plan-progress` events, so long steps such as `dnf install`
//! show a real progress bar instead of a spinner that never changes.

use std::sync::OnceLock;

use serde_json::Value;
use tauri::{AppHandle, Emitter};

/// Event the UI listens on.
pub const PROGRESS_EVENT: &str = "servora://plan-progress";

/// Prefix the helper uses for progress lines on stderr.
pub const PROGRESS_PREFIX: &str = "servora-progress:";

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Remember the window handle; called once during setup.
pub fn init(app: AppHandle) {
    let _ = APP.set(app);
}

/// Forward one helper progress line to the UI. Unknown payloads are ignored.
pub fn plan_step(payload: &str) {
    let Some(app) = APP.get() else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    if let Err(error) = app.emit(PROGRESS_EVENT, value) {
        crate::services::logging::warn(&format!("could not emit plan progress: {error}"));
    }
}
