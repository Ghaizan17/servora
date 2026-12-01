/**
 * Tiny observable store for the things several pages need: settings and the
 * last known service snapshot. No framework, just callbacks.
 */
import { api, isTauri } from "./ipc.js";

const listeners = new Set();

const state = {
  settings: {
    theme: "dark",
    fontScalePercent: 100,
    autoRefresh: true,
    refreshIntervalMs: 3000,
    minimizeToTray: true,
    startMinimized: false,
    showNotifications: true,
    confirmOnClose: true,
    phpVersion: null,
    logLineLimit: 300,
  },
  loaded: false,
};

export function getSettings() {
  return { ...state.settings };
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  for (const listener of listeners) listener(state);
}

/** Resolve the effective theme (System follows the desktop preference). */
export function effectiveTheme(theme) {
  if (theme === "system") {
    return window.matchMedia?.("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  return theme === "light" ? "light" : "dark";
}

export function applyTheme(theme) {
  const resolved = effectiveTheme(theme);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
}

/**
 * Enlarge or shrink the whole interface.
 *
 * Inside the desktop shell this is the native webview zoom, so padding and
 * icons grow with the text instead of being left behind. The design harness has
 * no native zoom, so it falls back to CSS `zoom` and still previews the effect.
 */
export function applyFontScale(percent) {
  const value = Number(percent);
  const safe = Number.isFinite(value) && value > 0 ? value : 100;
  if (!isTauri()) {
    document.body.style.zoom = String(safe / 100);
    return;
  }
  api.applyFontScale(safe).catch((error) => {
    console.warn("could not apply the text scale", error);
  });
}

export async function loadSettings() {
  try {
    const settings = await api.getSettings();
    state.settings = { ...state.settings, ...settings };
    state.loaded = true;
    applyTheme(state.settings.theme);
    applyFontScale(state.settings.fontScalePercent);
  } catch (error) {
    console.warn("could not load settings", error);
  }
  emit();
  return getSettings();
}

export async function saveSettings(patch) {
  const next = { ...state.settings, ...patch };
  const saved = await api.saveSettings(next);
  state.settings = { ...state.settings, ...saved };
  state.loaded = true;
  applyTheme(state.settings.theme);
  applyFontScale(state.settings.fontScalePercent);
  emit();
  return getSettings();
}

// Follow the desktop when the user picked "System".
if (typeof window !== "undefined" && window.matchMedia) {
  const query = window.matchMedia("(prefers-color-scheme: light)");
  query.addEventListener?.("change", () => {
    if (state.settings.theme === "system") applyTheme("system");
  });
}
