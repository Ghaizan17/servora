/**
 * Close / quit confirmation.
 *
 * The Rust side never closes on its own any more: the window close button and
 * the tray *Quit* entry both emit `servora://close-requested` and wait. This
 * module shows the question and answers it with `hide_to_tray` or `quit_app`.
 *
 * Services are never stopped here — systemd owns them, so quitting Servora
 * leaves httpd, PHP-FPM and MariaDB running.
 */
import { api, isTauri, onCloseRequested } from "../lib/ipc.js";
import { getSettings, saveSettings } from "../lib/store.js";
import { openModal, modalIsOpen } from "./modal.js";
import { toastError } from "./toast.js";

let initialized = false;

/** Attach the close-request listener exactly once. */
export function initClosePrompt() {
  if (initialized || !isTauri()) return;
  initialized = true;
  onCloseRequested((payload) => showClosePrompt(payload));
}

/**
 * Open the close dialog.
 *
 * @param {{minimizeToTray?: boolean}} [payload] sent by the backend
 */
export function showClosePrompt(payload = {}) {
  const settings = getSettings();
  const minimizeToTray = payload.minimizeToTray ?? settings.minimizeToTray;
  const alwaysAsk = settings.confirmOnClose !== false;

  // Never stack two of these (a double click on the title bar close button).
  if (modalIsOpen()) return;

  const body = document.createElement("div");
  body.className = "space-y-3.5";
  body.innerHTML = `
    <p class="text-[13px] leading-relaxed text-ink-soft">
      Do you want to quit Servora, or keep it running in the tray?
    </p>
    <div class="rounded-lg border border-line bg-panel-soft/60 px-3.5 py-3 text-[12px] leading-relaxed text-muted">
      <p class="flex items-center gap-2 text-ink-soft">
        <span class="dot" style="background-color: var(--color-ok)"></span>
        <span data-role="running">Checking services…</span>
      </p>
      <p class="mt-1.5">
        Quitting Servora never stops a service: systemd keeps Apache, PHP-FPM and
        MariaDB running. Use <span class="text-ink-soft">Stop All</span> when you
        really want them down.
      </p>
    </div>
    <label class="flex items-start gap-2.5 text-[12.5px] text-ink-soft">
      <input id="close-always-ask" type="checkbox" ${alwaysAsk ? "checked" : ""} class="mt-0.5 h-3.5 w-3.5 accent-[var(--color-accent)]" />
      <span>Ask before closing Servora</span>
    </label>
  `;

  const remember = body.querySelector("#close-always-ask");
  const running = body.querySelector('[data-role="running"]');

  const actions = [
    { label: "Cancel", onClick: (modal) => modal.close() },
    {
      label: minimizeToTray ? "Minimize to tray" : "Keep running",
      primary: true,
      onClick: (modal) => decide("tray", modal),
    },
    {
      label: "Quit Servora",
      tone: "danger",
      onClick: (modal) => decide("quit", modal),
    },
  ];

  let leaving = false;

  async function decide(choice, modal) {
    if (leaving) return;
    leaving = true;
    modal.setBusy(true, choice === "quit" ? "Quitting…" : "Hiding…");
    try {
      if (remember.checked !== alwaysAsk) {
        // Persisted first: the preference must survive the quit.
        await saveSettings({ confirmOnClose: remember.checked });
      }
    } catch (error) {
      console.warn("could not save the close prompt preference", error);
    }
    modal.close();
    try {
      if (choice === "quit") await api.quitApp();
      else if (minimizeToTray) await api.hideToTray();
    } catch (error) {
      leaving = false;
      toastError(error, choice === "quit" ? "Could not quit Servora" : "Could not hide Servora");
    }
  }

  const modal = openModal({
    title: "Close Servora?",
    description: "Your local environment is running.",
    body,
    width: "max-w-lg",
    actions,
  });

  api
    .getServicesStatus()
    .then((status) => {
      if (!status) return;
      const runningTotal = status.services?.filter(
        (service) => service.state === "active" || service.state === "activating",
      ).length;
      const count = runningTotal ?? status.running ?? 0;
      const total = status.total ?? status.services?.length ?? 0;
      running.textContent = status.error
        ? status.error.message
        : `${count} of ${total} services running`;
    })
    .catch(() => {
      running.textContent = "Services keep running in the background";
    });

  return modal;
}
