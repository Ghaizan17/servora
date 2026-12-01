//! Commands that end or hide the application.
//!
//! Both are answers to the close prompt ([`crate::close`]); the frontend is the
//! only thing that asks the user, and these commands carry out the decision.

use tauri::{AppHandle, Runtime, WebviewWindow};

use servora_core::resources::{self, SystemResources};

use crate::close;
use crate::error::{codes, ErrorPayload};
use crate::window;

/// Quit Servora. Running services are left untouched (systemd owns them).
#[tauri::command]
pub fn quit_app<R: Runtime>(app: AppHandle<R>) {
    close::exit(&app, "confirmed in the close prompt");
}

/// Keep Servora running and hide the window to the tray.
#[tauri::command]
pub fn hide_to_tray<R: Runtime>(app: AppHandle<R>) {
    close::hide_window(&app);
}

/// Real CPU / memory / disk / uptime readings for the dashboard.
///
/// Read as the desktop user from `/proc` and `statvfs`; no privilege, no
/// external command, and no made-up value when a source is unreadable. The disk
/// figure belongs to the filesystem Servora writes to (its data directory:
/// website metadata, backups, cache), which is not `/` on a machine with a
/// separate `/home`.
#[tauri::command]
pub fn get_system_resources() -> SystemResources {
    resources::read(&servora_core::storage::Paths::system().data_dir)
}

/// Whether the window is fullscreen right now.
#[tauri::command]
pub fn get_fullscreen(window: WebviewWindow) -> bool {
    window::is_fullscreen(&window)
}

/// Enter or leave fullscreen (`true` = go fullscreen).
#[tauri::command]
pub fn set_fullscreen(enabled: bool, window: WebviewWindow) -> Result<bool, ErrorPayload> {
    window::set_fullscreen(&window, enabled).map_err(|error| {
        ErrorPayload::new(
            codes::INTERNAL_ERROR,
            format!("fullscreen could not be changed: {error}"),
        )
    })
}

/// Flip fullscreen, returning the state the window reached.
#[tauri::command]
pub fn toggle_fullscreen(window: WebviewWindow) -> Result<bool, ErrorPayload> {
    window::toggle_fullscreen(&window).map_err(|error| {
        ErrorPayload::new(
            codes::INTERNAL_ERROR,
            format!("fullscreen could not be changed: {error}"),
        )
    })
}
