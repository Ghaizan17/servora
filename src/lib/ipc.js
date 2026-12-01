/**
 * IPC layer.
 *
 * Every call into Rust goes through `invoke`, and every failure is normalised
 * into a `ServoraError` that carries the stable `code` and the optional `hint`
 * produced by the backend. The UI never inspects raw error strings.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export class ServoraError extends Error {
  constructor(payload) {
    const message =
      typeof payload === "string"
        ? payload
        : payload?.message || "Unexpected error";
    super(message);
    this.name = "ServoraError";
    this.code = payload?.code || "unknown";
    this.hint = payload?.hint || null;
  }
}

export function isTauri() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function call(command, args) {
  if (!isTauri()) {
    throw new ServoraError({
      code: "not_tauri",
      message:
        "Servora must run inside its desktop shell. Start it with `npm run app:dev`.",
    });
  }
  try {
    return await invoke(command, args ?? {});
  } catch (error) {
    throw error instanceof ServoraError ? error : new ServoraError(error);
  }
}

export const api = {
  getServicesStatus: () => call("get_services_status"),
  getServiceStatus: (service) => call("get_service_status", { service }),
  startService: (service) => call("start_service", { service }),
  stopService: (service) => call("stop_service", { service }),
  restartService: (service) => call("restart_service", { service }),
  startAll: () => call("start_all_services"),
  stopAll: () => call("stop_all_services"),
  restartAll: () => call("restart_all_services"),
  getServiceLogs: (request) => call("get_service_logs", { request }),
  getLogsContext: () => call("get_logs_context"),
  getSettings: () => call("get_app_settings"),
  saveSettings: (settings) => call("save_app_settings", { settings }),
  reloadSettings: () => call("reload_app_settings"),
  getAppInfo: () => call("get_app_info"),
  getSystemResources: () => call("get_system_resources"),
  getAuthorizationInfo: () => call("get_authorization_info"),
  getSettingsLimits: () => call("get_settings_limits"),
  applyFontScale: (scalePercent) => call("apply_font_scale", { scalePercent }),

  // Native window state
  getFullscreen: () => call("get_fullscreen"),
  setFullscreen: (enabled) => call("set_fullscreen", { enabled }),
  toggleFullscreen: () => call("toggle_fullscreen"),

  // Application lifecycle (answers to the close prompt)
  quitApp: () => call("quit_app"),
  hideToTray: () => call("hide_to_tray"),

  // Website manager
  getWebsites: () => call("get_websites"),
  getWebsite: (website) => call("get_website", { website }),
  getWebsiteHistory: () => call("get_website_history"),
  getPhpRuntimes: () => call("get_php_runtimes"),
  getPhpRuntimeDetails: (runtime) => call("get_php_runtime_details", { runtime }),
  applyGlobalPhpVersion: () => call("apply_global_php_version"),
  setWebsitePhpVersion: (request) => call("set_website_php_version", { request }),
  startPhpPool: (runtime) => call("start_php_pool", { runtime }),
  installPhpVersion: (selector) => call("install_php_version", { request: { selector } }),
  installPhpExtensions: (runtime) => call("install_php_extensions", { runtime }),
  removePhpVersion: (runtime) => call("remove_php_version", { runtime }),
  getPhpPoolRecipe: (runtime) => call("php_pool_recipe", { runtime }),
  getHelperStatus: () => call("get_helper_status"),
  updateHelper: () => call("update_helper"),
  getVirtualhostStatus: (domain) => call("get_virtualhost_status", { domain }),
  detectProject: (path) => call("detect_project_type", { request: { path } }),
  validateDomain: (domain) => call("validate_domain", { domain }),
  checkDomainConflicts: (request, website) =>
    call("check_domain_conflicts", { request, website }),
  createWebsite: (request) => call("create_website", { request }),
  updateWebsite: (website, request) => call("update_website", { website, request }),
  renameWebsite: (website, domain, updateEnv = false) =>
    call("rename_website", { request: { website, domain, updateEnv } }),
  getWebsiteEnv: (website) => call("get_website_env", { website }),
  openSiteFolder: (website) => call("open_site_folder", { website }),
  removeWebsite: (website) => call("remove_website", { website }),
  getManagedDomains: () => call("get_managed_domains"),
  previewMigration: () => call("preview_siteforge_migration"),
  importWebsites: (domains, all = false) =>
    call("import_siteforge_websites", { request: { domains, all } }),
  getDiagnostics: () => call("get_environment_diagnostics"),
  getEnvironment: () => call("get_environment_setup"),
  validateApache: () => call("validate_apache_configuration"),
  reloadApache: () => call("reload_apache"),
  getSitePaths: () => call("get_site_paths"),
};

/** Batch progress events emitted by the Rust backend. */
export function onBatchProgress(handler) {
  if (!isTauri()) return () => {};
  const unlisten = listen("servora://batch-progress", (event) =>
    handler(event.payload),
  );
  return () => {
    unlisten.then((dispose) => dispose()).catch(() => {});
  };
}

/** Progress of a privileged plan (one event per step start/finish). */
export function onPlanProgress(handler) {
  if (!isTauri()) return () => {};
  const unlisten = listen("servora://plan-progress", (event) =>
    handler(event.payload ?? {}),
  );
  return () => {
    unlisten.then((dispose) => dispose()).catch(() => {});
  };
}

/** Fired when the window close button or the tray *Quit* entry is used. */
export function onCloseRequested(handler) {
  if (!isTauri()) return () => {};
  const unlisten = listen("servora://close-requested", (event) =>
    handler(event.payload ?? {}),
  );
  return () => {
    unlisten.then((dispose) => dispose()).catch(() => {});
  };
}

/** Fired when the tray changes something, so the dashboard can refresh. */
export function onTrayRefresh(handler) {
  if (!isTauri()) return () => {};
  const unlisten = listen("servora://tray-refresh", () => handler());
  return () => {
    unlisten.then((dispose) => dispose()).catch(() => {});
  };
}

/** Fired whenever the native window enters or leaves fullscreen. */
export function onFullscreen(handler) {
  if (!isTauri()) return () => {};
  const unlisten = listen("servora://fullscreen", (event) =>
    handler(Boolean(event.payload?.fullscreen)),
  );
  return () => {
    unlisten.then((dispose) => dispose()).catch(() => {});
  };
}
