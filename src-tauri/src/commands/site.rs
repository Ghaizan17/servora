//! Tauri commands for the Website Manager, Domain Manager and migration.
//!
//! Every handler is a thin adapter: validate the arguments, call
//! [`crate::services::sites::SiteService`] and translate errors into the
//! `{code, message, hint}` payload the frontend already understands.

use serde::{Deserialize, Serialize};
use tauri::State;

use servora_core::migration::MigrationScan;
use servora_core::operations::ConflictReport;
use servora_core::project::ProjectInspection;
use servora_core::virtualhost::ParsedVHost;
use servora_core::website::{Website, WebsiteInput};

use crate::error::{AppError, ErrorPayload};
use crate::services::sites::{
    ImportReport, PhpInfo, SiteOperationReport, SiteService, WebsiteView,
};
use crate::state::AppState;

fn service(state: &State<'_, AppState>) -> SiteService {
    SiteService::with_paths(state.site_paths())
}

/// Request body for create / update.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteRequest {
    pub name: String,
    pub domain: String,
    pub project_path: String,
    #[serde(default)]
    pub document_root: Option<String>,
    #[serde(default)]
    pub project_type: Option<String>,
    /// PHP runtime selector for this website (`None` follows the global setting).
    #[serde(default)]
    pub php_version: Option<String>,
}

impl From<WebsiteRequest> for WebsiteInput {
    fn from(value: WebsiteRequest) -> Self {
        WebsiteInput {
            name: value.name,
            domain: value.domain,
            project_path: value.project_path,
            document_root: value.document_root,
            project_type: value.project_type,
            php_version: value.php_version,
        }
    }
}

/// Body for `rename_website`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameRequest {
    pub website: String,
    pub domain: String,
    /// Also point the project's `.env` `APP_URL` at the new domain.
    #[serde(default)]
    pub update_env: bool,
}

/// Body for `import_siteforge_websites`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    #[serde(default)]
    pub domains: Vec<String>,
    /// Import every importable candidate.
    #[serde(default)]
    pub all: bool,
}

/// Body for project inspection.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathRequest {
    pub path: String,
}

// ------------------------------------------------------------------ reading

#[tauri::command]
pub async fn get_websites(state: State<'_, AppState>) -> Result<Vec<WebsiteView>, ErrorPayload> {
    service(&state).views().map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn get_website(
    website: String,
    state: State<'_, AppState>,
) -> Result<WebsiteView, ErrorPayload> {
    service(&state)
        .website_view(&website)
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn get_virtualhost_status(
    domain: String,
    state: State<'_, AppState>,
) -> Result<Option<ParsedVHost>, ErrorPayload> {
    service(&state)
        .virtualhost(&domain)
        .map_err(|error| error.to_payload())
}

/// PHP runtimes found on this machine, plus the version in effect.
#[tauri::command]
pub async fn get_php_runtimes(state: State<'_, AppState>) -> Result<PhpInfo, ErrorPayload> {
    Ok(service(&state).php_info())
}

/// Body for `set_website_php_version`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpVersionRequest {
    pub website: String,
    /// Runtime selector; `null` makes the website follow the global setting.
    #[serde(default)]
    pub php_version: Option<String>,
}

#[tauri::command]
pub async fn set_website_php_version(
    request: PhpVersionRequest,
    state: State<'_, AppState>,
) -> Result<SiteOperationReport, ErrorPayload> {
    service(&state)
        .set_php_version(&request.website, request.php_version)
        .await
        .map_err(|error| error.to_payload())
}

/// Open the project folder of a website in the desktop file manager.
#[tauri::command]
pub async fn open_site_folder(
    website: String,
    state: State<'_, AppState>,
) -> Result<String, ErrorPayload> {
    service(&state)
        .open_project_folder(&website)
        .map_err(|error| error.to_payload())
}

/// Modules, php.ini location and a few settings of one installed runtime.
#[tauri::command]
pub async fn get_php_runtime_details(
    runtime: String,
    state: State<'_, AppState>,
) -> Result<servora_core::php::PhpRuntimeDetails, ErrorPayload> {
    let info = service(&state).php_info();
    let found = info
        .runtimes
        .iter()
        .find(|candidate| candidate.id == runtime)
        .ok_or_else(|| {
            AppError::from(servora_core::CoreError::NotFound(format!(
                "PHP runtime `{runtime}`"
            )))
            .to_payload()
        })?;
    let binary = found
        .binary
        .as_deref()
        .map(std::path::PathBuf::from)
        .ok_or_else(|| {
            AppError::from(servora_core::CoreError::Unsupported(format!(
                "{} has no PHP CLI, so its modules and php.ini cannot be read",
                found.label
            )))
            .to_payload()
        })?;
    servora_core::php::runtime_details(&binary).map_err(|error| AppError::from(error).to_payload())
}

/// Body for `install_php_version`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPhpRequest {
    /// Catalogue selector: `system`, `remi-8.2`, …
    pub selector: String,
}

/// Install one PHP version with dnf, through the privileged helper.
#[tauri::command]
pub async fn install_php_version(
    request: InstallPhpRequest,
    state: State<'_, AppState>,
) -> Result<SiteOperationReport, ErrorPayload> {
    service(&state)
        .install_php(&request.selector)
        .await
        .map_err(|error| error.to_payload())
}

/// Remove one PHP version: stop its pool first, then `dnf remove` the packages.
#[tauri::command]
pub async fn remove_php_version(
    runtime: String,
    state: State<'_, AppState>,
) -> Result<crate::services::sites::PhpRemovalReport, ErrorPayload> {
    let sites = service(&state);

    // The pool must go down before its files are removed.
    if let Some(runtime_info) = sites
        .php_inventory()
        .runtimes
        .iter()
        .find(|entry| entry.id == runtime)
        .cloned()
    {
        if let Some(unit) = runtime_info.unit.clone() {
            if let Ok(client) = state.client().await {
                let _ = client.operate_pool(&unit, false).await;
            }
        }
    }

    sites
        .remove_php(&runtime)
        .await
        .map_err(|error| error.to_payload())
}

/// Install the extensions a runtime is missing and restart its pool.
#[tauri::command]
pub async fn install_php_extensions(
    runtime: String,
    state: State<'_, AppState>,
) -> Result<crate::services::sites::PhpExtensionReport, ErrorPayload> {
    let mut report = service(&state)
        .install_php_extensions(&runtime)
        .await
        .map_err(|error| error.to_payload())?;

    if report.success {
        if let Some(unit) = report.unit.clone() {
            match state.client().await {
                Ok(client) => match client.operate_pool(&unit, true).await {
                    Ok(status) => {
                        report.restarted_pool = status.state == "active";
                        if !report.restarted_pool {
                            report.pool_restart_error = Some(format!("{unit} is {}", status.state));
                        }
                    }
                    Err(error) => report.pool_restart_error = Some(error.to_string()),
                },
                Err(error) => report.pool_restart_error = Some(error.to_string()),
            }
        }
    }
    Ok(report)
}

/// Manual pool recipe for a phpenv build: Servora never starts those itself.
#[tauri::command]
pub fn php_pool_recipe(
    runtime: String,
    state: State<'_, AppState>,
) -> Result<servora_core::php::PhpPoolRecipe, ErrorPayload> {
    service(&state)
        .php_pool_recipe(&runtime)
        .map_err(|error| error.to_payload())
}

/// Start the php-fpm pool of a detected runtime (`php-fpm.service`,
/// `phpXY-php-fpm.service`). phpenv pools are refused: they are not units.
#[tauri::command]
pub async fn start_php_pool(
    runtime: String,
    state: State<'_, AppState>,
) -> Result<crate::services::systemd::PhpPoolStatus, ErrorPayload> {
    let unit = service(&state)
        .php_pool_unit(&runtime)
        .map_err(|error| error.to_payload())?;
    let client = state.client().await.map_err(|error| error.to_payload())?;
    client
        .operate_pool(&unit, false)
        .await
        .map_err(|error| error.to_payload())
}

/// Rewrite the VirtualHosts of the websites that follow the global PHP version.
#[tauri::command]
pub async fn apply_global_php_version(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, ErrorPayload> {
    service(&state)
        .apply_global_php_version()
        .await
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn get_website_history(
    state: State<'_, AppState>,
) -> Result<Vec<crate::services::sites::HistoryEntry>, ErrorPayload> {
    Ok(service(&state).history())
}

// --------------------------------------------------------------- validation

#[tauri::command]
pub async fn detect_project_type(
    request: PathRequest,
    state: State<'_, AppState>,
) -> Result<ProjectInspection, ErrorPayload> {
    service(&state)
        .inspect_project(std::path::Path::new(&request.path))
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn detect_document_root(
    request: PathRequest,
    state: State<'_, AppState>,
) -> Result<ProjectInspection, ErrorPayload> {
    service(&state)
        .inspect_project(std::path::Path::new(&request.path))
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn validate_domain(
    domain: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, ErrorPayload> {
    service(&state)
        .validate_domain(&domain)
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn check_domain_conflicts(
    request: WebsiteRequest,
    website: Option<String>,
    state: State<'_, AppState>,
) -> Result<ConflictReport, ErrorPayload> {
    service(&state)
        .conflicts(&WebsiteInput::from(request), website.as_deref())
        .map_err(|error| error.to_payload())
}

// --------------------------------------------------------------- operations

#[tauri::command]
pub async fn create_website(
    request: WebsiteRequest,
    state: State<'_, AppState>,
) -> Result<SiteOperationReport, ErrorPayload> {
    let _guard = state.site_lock().await;
    service(&state)
        .create(&WebsiteInput::from(request))
        .await
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn update_website(
    website: String,
    request: WebsiteRequest,
    state: State<'_, AppState>,
) -> Result<SiteOperationReport, ErrorPayload> {
    let _guard = state.site_lock().await;
    service(&state)
        .update(&website, &WebsiteInput::from(request))
        .await
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn rename_website(
    request: RenameRequest,
    state: State<'_, AppState>,
) -> Result<SiteOperationReport, ErrorPayload> {
    let _guard = state.site_lock().await;
    service(&state)
        .rename(&request.website, &request.domain, request.update_env)
        .await
        .map_err(|error| error.to_payload())
}

/// The project `.env` of one website, as far as the domain editor needs it.
#[tauri::command]
pub async fn get_website_env(
    website: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, ErrorPayload> {
    service(&state)
        .env_view(&website)
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn remove_website(
    website: String,
    state: State<'_, AppState>,
) -> Result<SiteOperationReport, ErrorPayload> {
    let _guard = state.site_lock().await;
    service(&state)
        .remove(&website)
        .await
        .map_err(|error| error.to_payload())
}

// ------------------------------------------------------------------ domains

#[tauri::command]
pub async fn get_managed_domains(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, ErrorPayload> {
    service(&state)
        .managed_domains()
        .map_err(|error| error.to_payload())
}

// ---------------------------------------------------------------- migration

#[tauri::command]
pub async fn preview_siteforge_migration(
    state: State<'_, AppState>,
) -> Result<MigrationScan, ErrorPayload> {
    service(&state)
        .preview_migration()
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn import_siteforge_websites(
    request: ImportRequest,
    state: State<'_, AppState>,
) -> Result<ImportReport, ErrorPayload> {
    let _guard = state.site_lock().await;
    let service = service(&state);
    let domains = if request.all {
        service
            .preview_migration()
            .map_err(|error| error.to_payload())?
            .importable()
            .into_iter()
            .map(|candidate| candidate.domain.clone())
            .collect()
    } else {
        request.domains
    };
    service
        .import(&domains)
        .await
        .map_err(|error| error.to_payload())
}

// -------------------------------------------------------------- diagnostics

#[tauri::command]
pub async fn get_environment_diagnostics(
    state: State<'_, AppState>,
) -> Result<servora_core::diagnostics::DiagnosticsReport, ErrorPayload> {
    service(&state)
        .diagnostics()
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn get_environment_setup(
    state: State<'_, AppState>,
) -> Result<servora_core::diagnostics::EnvironmentReport, ErrorPayload> {
    service(&state)
        .environment()
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn validate_apache_configuration(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, ErrorPayload> {
    service(&state)
        .validate_apache()
        .map_err(|error| error.to_payload())
}

#[tauri::command]
pub async fn reload_apache(
    state: State<'_, AppState>,
) -> Result<servora_core::plan::PlanOutcome, ErrorPayload> {
    let _guard = state.site_lock().await;
    service(&state)
        .reload_apache()
        .await
        .map_err(|error| error.to_payload())
}

// ------------------------------------------------------------------- helper

/// Paths the UI needs (data directory, Apache configuration directory, …).
#[tauri::command]
pub async fn get_site_paths(state: State<'_, AppState>) -> Result<serde_json::Value, ErrorPayload> {
    let paths = state.site_paths();
    Ok(serde_json::json!({
        "configDir": paths.config_dir.display().to_string(),
        "dataDir": paths.data_dir.display().to_string(),
        // Backups are written by the helper, which runs as root.
        "backupsDir": "/var/lib/servora/backups",
        "apacheConfDir": paths.apache_conf_dir.display().to_string(),
        "hostsFile": paths.hosts_file.display().to_string(),
        "helperPath": paths.helper_path.display().to_string(),
        "helperInstalled": paths.helper_path.exists(),
    }))
}

/// Helper used by tests to build a deterministic request body.
impl WebsiteRequest {
    pub fn new(name: &str, domain: &str, project_path: &str, document_root: Option<&str>) -> Self {
        Self {
            name: name.into(),
            domain: domain.into(),
            project_path: project_path.into(),
            document_root: document_root.map(str::to_string),
            project_type: None,
            php_version: None,
        }
    }
}

#[allow(dead_code)]
fn _assert_website_serialises(website: &Website) -> String {
    serde_json::to_string(website).unwrap_or_default()
}
