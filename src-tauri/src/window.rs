//! Native window state that the frontend only mirrors.
//!
//! Fullscreen is a window property, never a CSS trick: the shell keeps the
//! sidebar and every page layout, only the window frame disappears. The state is
//! always read back from the window instead of being assumed, so the button, the
//! menu entry and the shortcut cannot drift apart.

use serde::Serialize;
use tauri::{Emitter, Runtime, WebviewWindow};

/// Emitted whenever the native fullscreen state changes.
pub const FULLSCREEN_EVENT: &str = "servora://fullscreen";

/// Payload of [`FULLSCREEN_EVENT`].
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullscreenState {
    pub fullscreen: bool,
}

/// Read the real state from the window.
pub fn is_fullscreen<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    window.is_fullscreen().unwrap_or(false)
}

/// Tell the frontend what the window is doing right now.
pub fn emit_state<R: Runtime>(window: &WebviewWindow<R>) {
    let _ = window.emit(
        FULLSCREEN_EVENT,
        FullscreenState {
            fullscreen: is_fullscreen(window),
        },
    );
}

/// Enter or leave fullscreen, then report the state the window really reached.
pub fn set_fullscreen<R: Runtime>(window: &WebviewWindow<R>, enabled: bool) -> tauri::Result<bool> {
    window.set_fullscreen(enabled)?;
    let state = is_fullscreen(window);
    emit_state(window);
    Ok(state)
}

/// Flip fullscreen based on the state the window reports.
pub fn toggle_fullscreen<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<bool> {
    set_fullscreen(window, !is_fullscreen(window))
}
