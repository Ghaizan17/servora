//! Close and quit confirmation.
//!
//! The window close button and the tray *Quit* entry both go through here.
//! Nothing is decided in Rust when the user asks to close: the window is kept
//! open and the webview shows the prompt, because the choice (minimize to the
//! tray, quit, or stay) is a user interface decision. The frontend answers with
//! the `quit_app` or `hide_to_tray` command.
//!
//! Services are never touched: systemd owns their lifecycle, so quitting Servora
//! always leaves httpd, PHP-FPM and MariaDB running.

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::models::settings::AppSettings;
use crate::services::logging;
use crate::state::AppState;

/// Emitted to the frontend when the user asks to close the application.
pub const CLOSE_REQUESTED_EVENT: &str = "servora://close-requested";

/// Payload for [`CLOSE_REQUESTED_EVENT`].
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseRequestPayload {
    /// Whether "Minimize to tray" is offered (the user's stored preference).
    pub minimize_to_tray: bool,
}

/// A close request coming from the window itself (title bar close button).
pub fn on_window_close<R: Runtime>(app: &AppHandle<R>) {
    let settings = app.state::<AppState>().settings();
    if settings.confirm_on_close {
        prompt(app, &settings, "window close");
        return;
    }
    if settings.minimize_to_tray {
        hide_window(app);
    } else {
        exit(app, "window close (no prompt)");
    }
}

/// A quit request coming from the tray menu. Quitting always means quitting;
/// only the prompt can still cancel it.
pub fn on_quit_request<R: Runtime>(app: &AppHandle<R>) {
    let settings = app.state::<AppState>().settings();
    if settings.confirm_on_close {
        prompt(app, &settings, "tray quit");
        return;
    }
    exit(app, "tray quit (no prompt)");
}

/// Keep the window, raise it and let the webview ask the question.
fn prompt<R: Runtime>(app: &AppHandle<R>, settings: &AppSettings, source: &str) {
    // The prompt lives in the webview, so a hidden-to-tray window has to come back.
    crate::tray::show_dashboard(app);

    let payload = CloseRequestPayload {
        minimize_to_tray: settings.minimize_to_tray,
    };
    match app.emit(CLOSE_REQUESTED_EVENT, payload) {
        Ok(()) => logging::info(&format!(
            "{source} intercepted; waiting for the close prompt"
        )),
        Err(err) => {
            // Without a webview the question can never be answered: fall back to
            // the plain behaviour so the window cannot get stuck open.
            logging::warn(&format!(
                "could not show the close prompt ({err}); closing instead"
            ));
            if settings.minimize_to_tray {
                hide_window(app);
            } else {
                exit(app, "prompt unavailable");
            }
        }
    }
}

/// Hide the main window; the application and every service keep running.
pub fn hide_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
        logging::info("window hidden to tray; services left running");
    } else {
        logging::warn("no main window to hide");
    }
}

/// Leave the application. Services are not stopped.
pub fn exit<R: Runtime>(app: &AppHandle<R>, reason: &str) {
    logging::info(&format!("quitting ({reason}); services left running"));
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_is_camel_case() {
        let json = serde_json::to_string(&CloseRequestPayload {
            minimize_to_tray: true,
        })
        .unwrap();
        assert_eq!(json, "{\"minimizeToTray\":true}");
    }

    #[test]
    fn event_name_is_stable() {
        assert_eq!(CLOSE_REQUESTED_EVENT, "servora://close-requested");
    }
}
