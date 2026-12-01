//! Website manager orchestration.
//!
//! This module glues `servora-core` to the Tauri application:
//!
//! 1. read the current system state (hosts file, Apache configuration, SELinux),
//! 2. ask the core to build a plan,
//! 3. execute it through the privileged helper,
//! 4. reconcile the metadata store with the result.
//!
//! Nothing here re-implements business rules — validation, rendering and
//! rollback all live in the core crate.

use std::path::Path;

use serde::{Deserialize, Serialize};

use servora_core::diagnostics::{self, DiagnosticsReport, EnvironmentReport};
use servora_core::envfile;
use servora_core::hosts::HostsFile;
use servora_core::migration::{
    self, MigrationCandidate, MigrationLog, MigrationRecord, MigrationScan,
};
use servora_core::operations::{
    check_conflicts, create_plan, live_status, remove_plan, update_plan, ConflictReport,
    SiteContext, WebsiteLiveStatus,
};
use servora_core::php::{self, PhpInventory, PhpResolution, PhpRuntime, PhpenvInfo};
use servora_core::plan::{Plan, PlanOutcome};
use servora_core::project::{self, ProjectInspection};
use servora_core::selinux::SelinuxMode;
use servora_core::storage::{now_ms, Paths};
use servora_core::virtualhost::{self, ParsedVHost};
use servora_core::website::{ResolvedWebsite, Website, WebsiteInput, WebsiteOrigin, WebsiteStore};

use crate::error::{AppError, AppResult};
use crate::services::{logging, privileged};

/// User the Apache worker runs as.
pub const DEFAULT_APACHE_USER: &str = "apache";

/// How long a detected PHP inventory is reused.
const PHP_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(15);

/// Process wide cache for [`php::detect`], cleared after a package install.
fn php_cache() -> &'static std::sync::Mutex<Option<(std::time::Instant, PhpInventory)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<Option<(std::time::Instant, PhpInventory)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(None))
}

/// How long the Remi package list is reused. It only changes when the
/// repository does, and asking costs one `dnf repoquery` run.
const REMI_TTL: std::time::Duration = std::time::Duration::from_secs(300);

/// Which parallel PHP builds the Remi repository offers on this release.
///
/// `None` when the question cannot be answered (no dnf, no repository, offline);
/// the catalogue then keeps every version installable instead of guessing.
fn remi_availability(fedora_release: Option<&str>) -> Option<php::RemiAvailability> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<Option<(std::time::Instant, Option<php::RemiAvailability>)>>,
    > = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(None));

    if let Ok(guard) = cache.lock() {
        if let Some((at, value)) = guard.as_ref() {
            if at.elapsed() < REMI_TTL {
                return value.clone();
            }
        }
    }

    let answer = php::query_remi_versions(fedora_release);
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((std::time::Instant::now(), answer.clone()));
    }
    answer
}

/// Fedora release string from `/etc/fedora-release`, used to build the Remi
/// release RPM URL.
fn read_fedora_release() -> Option<String> {
    let text = std::fs::read_to_string("/etc/fedora-release").ok()?;
    let first = text.lines().next()?.trim().to_string();
    if first.is_empty() {
        None
    } else {
        Some(first)
    }
}

/// True when a `remi*.repo` file is already present.
///
/// Fedora 41+ reads repository files from `/usr/share/dnf5/repos.d` (where the
/// Remi release RPM installs them), older releases from `/etc/yum.repos.d`; both
/// are checked.
fn remi_repository_configured() -> bool {
    const DIRS: [&str; 3] = [
        "/usr/share/dnf5/repos.d",
        "/etc/yum.repos.d",
        "/etc/dnf/repos.d",
    ];
    DIRS.iter().any(|directory| {
        let Ok(entries) = std::fs::read_dir(directory) else {
            return false;
        };
        entries.flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .starts_with("remi")
        })
    })
}

/// A website plus the state Servora observed on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebsiteView {
    #[serde(flatten)]
    pub website: Website,
    pub url: String,
    pub status: WebsiteLiveStatus,
    /// Single word the UI can switch on: `live` or the first thing that is wrong.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl WebsiteView {
    fn build(website: Website, paths: &Paths, hosts: &str) -> Self {
        let status = live_status(&website, paths, hosts);
        let state = if status.healthy {
            "live"
        } else if !status.config_exists {
            "config-missing"
        } else if !status.serves_domain {
            "config-mismatch"
        } else if !status.document_root_exists {
            "project-missing"
        } else if !status.hosts_state.is_present() {
            "hosts-missing"
        } else {
            "degraded"
        };
        WebsiteView {
            url: website.url(),
            detail: status.warnings.first().cloned(),
            status,
            state: state.to_string(),
            website,
        }
    }
}

/// PHP section of the Settings page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpInfo {
    pub runtimes: Vec<PhpRuntime>,
    pub phpenv: PhpenvInfo,
    pub default_id: Option<String>,
    /// Version pinned in the settings (`None` = automatic).
    pub global: Option<String>,
    /// Runtime a website that does not pin a version would use.
    pub effective_id: Option<String>,
    pub effective_version: Option<String>,
    pub socket: Option<String>,
    pub notes: Vec<String>,
    pub warning: Option<String>,
    /// Copyable install recipes, for when no runtime was found at all.
    pub install_hints: Vec<servora_core::php::PhpInstallHint>,
    /// Every version Servora knows about, installed or not.
    pub catalog: Vec<servora_core::php::PhpCatalogEntry>,
}

/// Result of a create / update / remove / import.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteOperationReport {
    pub operation: String,
    pub website_id: Option<String>,
    pub website_name: Option<String>,
    pub success: bool,
    pub outcome: Option<PlanOutcome>,
    pub website: Option<Website>,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Result of removing one PHP version.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpRemovalReport {
    pub runtime: String,
    /// Pool unit that was stopped and is gone afterwards.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub packages: Vec<String>,
    /// Websites (or the global setting) that still pointed here.
    pub blocked_by: Vec<String>,
}

/// Result of installing the missing extensions of one runtime.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpExtensionReport {
    pub runtime: String,
    /// Pool unit that must be restarted so the new modules are loaded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub packages: Vec<String>,
    pub restarted_pool: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool_restart_error: Option<String>,
}

/// Result of an import run.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: Vec<SiteOperationReport>,
    pub skipped: Vec<String>,
    pub failed: Vec<SiteOperationReport>,
}

/// One history entry (proves what Servora did and when).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub at_ms: i64,
    pub operation: String,
    pub website: String,
    pub success: bool,
    pub summary: String,
}

/// Facade over the core used by the Tauri commands.
#[derive(Debug, Clone)]
pub struct SiteService {
    paths: Paths,
}

impl Default for SiteService {
    fn default() -> Self {
        Self::new()
    }
}

impl SiteService {
    pub fn new() -> Self {
        Self {
            paths: Paths::system(),
        }
    }

    pub fn with_paths(paths: Paths) -> Self {
        Self { paths }
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    // ---------------------------------------------------------------- state

    pub fn store(&self) -> AppResult<WebsiteStore> {
        self.paths.ensure_dirs()?;
        Ok(WebsiteStore::load(&self.paths.websites_file())?)
    }

    /// Merge the stored website records with the Servora configurations that
    /// exist on disk.
    ///
    /// `websites.json` is a cache: it can be missing after a profile reset even
    /// though Apache still serves the sites, which used to leave the Websites page
    /// empty while the Domain manager listed the domains. Every
    /// `# Managed by Servora` VirtualHost without a stored record is adopted back
    /// with `origin: recovered`, so the two pages agree again.
    pub fn reconcile(&self) -> AppResult<usize> {
        let mut store = self.store()?;
        let recovered = servora_core::recover::recover_sites(&self.paths)?;
        let mut adopted = Vec::new();

        for candidate in recovered {
            let site = candidate.website;
            let known = store
                .websites()
                .iter()
                .any(|existing| existing.id == site.id || existing.domain == site.domain);
            if known {
                continue;
            }
            store.upsert(site.clone());
            adopted.push(site);
        }

        if adopted.is_empty() {
            return Ok(0);
        }

        store.save()?;
        for site in &adopted {
            log::info!(
                "adopted {} from {} (metadata was missing)",
                site.domain,
                site.project_path
            );
            self.append_history(
                "recover",
                &site.name,
                true,
                &format!(
                    "rebuilt the record for {} from its VirtualHost",
                    site.domain
                ),
            );
        }
        Ok(adopted.len())
    }

    pub fn hosts_text(&self) -> AppResult<String> {
        Ok(
            servora_core::storage::read_to_string_opt(&self.paths.hosts_file)?
                .unwrap_or_else(|| "127.0.0.1 localhost\n".to_string()),
        )
    }

    /// Apache worker user; detected from `httpd.conf` when possible.
    pub fn apache_user(&self) -> String {
        let configured = std::fs::read_to_string("/etc/httpd/conf/httpd.conf")
            .ok()
            .and_then(|text| {
                text.lines().find_map(|line| {
                    let line = line.trim();
                    line.strip_prefix("User ")
                        .map(|value| value.trim().to_string())
                })
            });
        configured.unwrap_or_else(|| DEFAULT_APACHE_USER.to_string())
    }

    pub fn selinux_mode(&self) -> SelinuxMode {
        std::process::Command::new("getenforce")
            .output()
            .ok()
            .map(|output| SelinuxMode::parse(&String::from_utf8_lossy(&output.stdout)))
            .unwrap_or(SelinuxMode::Unknown)
    }

    pub fn php_socket(&self) -> Option<String> {
        let socket = virtualhost::DEFAULT_PHP_FPM_SOCKET;
        if Path::new(socket).exists() {
            Some(socket.to_string())
        } else {
            None
        }
    }

    // ------------------------------------------------------------------ php

    /// PHP runtimes discovered on this machine (cached briefly: detection runs
    /// `php -v` for every version).
    pub fn php_inventory(&self) -> PhpInventory {
        if let Ok(guard) = php_cache().lock() {
            if let Some((at, inventory)) = guard.as_ref() {
                if at.elapsed() < PHP_CACHE_TTL {
                    return inventory.clone();
                }
            }
        }

        let inventory = php::detect(&php::DetectionPaths::system());
        if let Ok(mut guard) = php_cache().lock() {
            *guard = Some((std::time::Instant::now(), inventory.clone()));
        }
        inventory
    }

    /// Drop the detection cache, e.g. right after a package was installed.
    pub fn invalidate_php_cache(&self) {
        if let Ok(mut guard) = php_cache().lock() {
            *guard = None;
        }
    }

    /// PHP version chosen in the settings, sanitised.
    pub fn global_php_version(&self) -> Option<String> {
        let raw = crate::services::config::load().php_version?;
        php::validate_selector(&raw).ok().flatten()
    }

    /// Resolve what a website (or a website that does not pin a version) gets.
    pub fn php_resolution(&self, website: Option<&str>) -> PhpResolution {
        let global = self.global_php_version();
        self.php_inventory().resolve(website, global.as_deref())
    }

    /// Manual pool recipe for a phpenv build (no unit, not managed by Servora).
    pub fn php_pool_recipe(&self, runtime_id: &str) -> AppResult<php::PhpPoolRecipe> {
        let inventory = self.php_inventory();
        let runtime = inventory
            .runtimes
            .iter()
            .find(|runtime| runtime.id == runtime_id)
            .ok_or_else(|| {
                AppError::from(servora_core::CoreError::NotFound(format!(
                    "PHP runtime `{runtime_id}`"
                )))
            })?;

        if runtime.source != php::PhpSource::Phpenv {
            return Err(AppError::from(servora_core::CoreError::Conflict(format!(
                "{} already has a systemd pool; only phpenv builds need a manual recipe",
                runtime.label
            ))));
        }

        let binary = runtime.fpm_binary.as_deref().ok_or_else(|| {
            AppError::from(servora_core::CoreError::NotFound(format!(
                "php-fpm for {}",
                runtime.label
            )))
        })?;
        Ok(php::phpenv_pool_recipe(
            std::path::Path::new(binary),
            &runtime.version,
        ))
    }

    /// Everything the Settings page needs to render the PHP section.
    pub fn php_info(&self) -> PhpInfo {
        let inventory = self.php_inventory();
        let global = self.global_php_version();
        let resolution = inventory.resolve(None, global.as_deref());
        let no_runtimes = inventory.runtimes.is_empty();
        let fedora_release = read_fedora_release();
        let availability = remi_availability(fedora_release.as_deref());
        let catalog = php::catalog(&inventory, availability.as_ref());
        PhpInfo {
            runtimes: inventory.runtimes,
            phpenv: inventory.phpenv,
            default_id: inventory.default_id,
            global,
            effective_id: resolution.effective_id,
            effective_version: resolution.version,
            socket: resolution.socket,
            notes: inventory.notes,
            warning: resolution.warning,
            install_hints: if no_runtimes {
                php::install_hints()
            } else {
                Vec::new()
            },
            catalog,
        }
    }

    /// The systemd unit that serves a detected runtime's pool.
    ///
    /// Errors explain why nothing can be started: phpenv is not a service
    /// manager, and a package directory without its unit file cannot be started
    /// either. The returned name has passed [`php::is_pool_unit`].
    pub fn php_pool_unit(&self, runtime_id: &str) -> AppResult<String> {
        let inventory = self.php_inventory();
        let runtime = inventory.find(runtime_id).ok_or_else(|| {
            AppError::from(servora_core::CoreError::NotFound(format!(
                "PHP runtime `{runtime_id}`"
            )))
        })?;

        let Some(unit) = runtime.unit.clone() else {
            return Err(AppError::from(servora_core::CoreError::Unsupported(
                format!(
                    "{} is not managed by systemd; start its php-fpm by hand (see the README)",
                    runtime.label
                ),
            )));
        };
        if !php::is_pool_unit(&unit) {
            return Err(AppError::from(servora_core::CoreError::Internal(format!(
                "refusing to start {unit}: it is not a php-fpm pool unit"
            ))));
        }
        if !runtime.unit_installed {
            return Err(AppError::from(servora_core::CoreError::NotFound(format!(
                "{unit} is not installed on this system"
            ))));
        }
        Ok(unit)
    }

    /// Install one catalogue version through the privileged helper.
    ///
    /// Only PHP packages can be requested: the package list comes from
    /// [`php::install_packages`] and the helper validates it again before dnf
    /// runs. A Remi version also installs the Remi release RPM when that
    /// repository is not configured yet.
    /// Remove one PHP version again (`dnf remove`), refusing while anything uses it.
    pub async fn remove_php(&self, runtime_id: &str) -> AppResult<PhpRemovalReport> {
        let inventory = self.php_inventory();
        let runtime = inventory
            .runtimes
            .iter()
            .find(|runtime| runtime.id == runtime_id)
            .cloned()
            .ok_or_else(|| {
                AppError::from(servora_core::CoreError::NotFound(format!(
                    "PHP runtime `{runtime_id}`"
                )))
            })?;

        if runtime.source == php::PhpSource::Phpenv {
            return Err(AppError::from(servora_core::CoreError::Unsupported(
                "phpenv builds are removed with `phpenv uninstall`, not by dnf".to_string(),
            )));
        }

        let packages = php::removal_packages(&runtime);
        if packages.is_empty() {
            return Err(AppError::from(servora_core::CoreError::Unsupported(
                format!("{} has no removable packages", runtime.label),
            )));
        }

        // Refuse while a website or the global setting still points here: the
        // vhost would be left pointing at a socket that no longer exists.
        let mut blocked_by = Vec::new();
        if self.global_php_version().as_deref() == Some(runtime_id) {
            blocked_by.push("the global PHP version".to_string());
        }
        for website in self.store()?.websites() {
            if website.php_version.as_deref() == Some(runtime_id) {
                blocked_by.push(format!("{} ({})", website.name, website.domain));
            }
        }
        if !blocked_by.is_empty() {
            return Err(AppError::from(servora_core::CoreError::Conflict(format!(
                "{} is still used by {}; choose another version there first",
                runtime.label,
                blocked_by.join(", ")
            ))));
        }

        let plan = servora_core::operations::remove_php_plan(&runtime)?;
        let outcome = self.run(&plan).await?;
        self.invalidate_php_cache();

        let mut report = PhpRemovalReport {
            runtime: runtime_id.to_string(),
            unit: runtime.unit.clone(),
            success: outcome.success,
            message: outcome.failure_message(),
            packages,
            blocked_by,
        };
        if !outcome.success {
            let detail = report
                .message
                .clone()
                .unwrap_or_else(|| "the removal did not run".to_string());
            logging::warn(&format!("removing {} failed: {detail}", runtime.label));
        }
        Ok(report)
    }

    /// Install the extensions a runtime is missing (`phpNN-php-mbstring`, …).
    ///
    /// A bare `php-fpm` has no mbstring, which makes every Laravel page answer
    /// HTTP 500 with "undefined function mb_split".
    pub async fn install_php_extensions(&self, runtime_id: &str) -> AppResult<PhpExtensionReport> {
        let inventory = self.php_inventory();
        let runtime = inventory
            .runtimes
            .iter()
            .find(|runtime| runtime.id == runtime_id)
            .cloned()
            .ok_or_else(|| {
                AppError::from(servora_core::CoreError::NotFound(format!(
                    "PHP runtime `{runtime_id}`"
                )))
            })?;

        let packages = php::extension_packages_for(&runtime);
        if packages.is_empty() {
            return Err(AppError::from(servora_core::CoreError::Unsupported(
                format!("{} has no installable extension packages", runtime.label),
            )));
        }

        let plan = servora_core::plan::Plan::new("install-php-extensions", None).push(
            servora_core::plan::Step::new(
                "install-packages-0",
                format!("dnf install -y {}", packages.join(" ")),
                servora_core::plan::StepAction::InstallPackages {
                    packages: packages.clone(),
                    enable_repos: Vec::new(),
                    label: format!("PHP extensions for {}", runtime.label),
                },
            ),
        );
        let outcome = self.run(&plan).await?;
        self.invalidate_php_cache();

        let mut report = PhpExtensionReport {
            runtime: runtime_id.to_string(),
            unit: runtime.unit.clone(),
            success: outcome.success,
            message: outcome.failure_message(),
            packages,
            restarted_pool: false,
            pool_restart_error: None,
        };

        if !outcome.success {
            let detail = report
                .message
                .clone()
                .unwrap_or_else(|| "the install did not run".to_string());
            logging::warn(&format!(
                "installing extensions for {} failed: {detail}",
                runtime.label
            ));
        }

        Ok(report)
    }

    pub async fn install_php(&self, selector: &str) -> AppResult<SiteOperationReport> {
        let inventory = self.php_inventory();
        let fedora_release = read_fedora_release();
        let availability = remi_availability(fedora_release.as_deref());
        let entry = php::catalog(&inventory, availability.as_ref())
            .into_iter()
            .find(|entry| entry.selector == selector)
            .ok_or_else(|| {
                AppError::from(servora_core::CoreError::NotFound(format!(
                    "PHP version `{selector}`"
                )))
            })?;

        if entry.installed {
            return Err(AppError::from(servora_core::CoreError::Conflict(format!(
                "{} is already installed",
                entry.label
            ))));
        }

        // Fail with the reason instead of letting dnf answer
        // "No match for argument: php74-php-fpm".
        php::ensure_installable(&entry).map_err(AppError::from)?;

        let plan = servora_core::operations::install_php_plan(
            &entry,
            remi_repository_configured(),
            fedora_release.as_deref(),
        )?;

        let outcome = self.run(&plan).await?;
        let mut report = SiteOperationReport {
            operation: "install-php".into(),
            website_id: None,
            website_name: Some(entry.label.clone()),
            success: outcome.success,
            warnings: outcome.warnings.clone(),
            outcome: Some(outcome.clone()),
            website: None,
            message: outcome.failure_message(),
        };

        if outcome.success {
            // The new binary and unit must be visible immediately afterwards.
            self.invalidate_php_cache();
            report.message = Some(format!("{} installed", entry.label));
            report.warnings.push(
                "The pool is not started automatically; use Start pool (or `systemctl enable --now` the unit) to serve it."
                    .to_string(),
            );
        } else {
            // Keep the real dnf (or helper) output in the app log so it can be
            // inspected after the toast has gone.
            let detail = report
                .message
                .clone()
                .unwrap_or_else(|| "the install did not run".to_string());
            logging::warn(&format!("installing {} failed: {detail}", entry.label));
            report.message = Some(detail);
            if outcome.operation == "rejected" {
                report.warnings.push(
                    "The privileged helper refused the plan. If Servora was just updated, rebuild the helper (npm run app:build) so it knows the install step."
                        .to_string(),
                );
            }
        }
        Ok(report)
    }

    /// Rewrite every website that follows the global PHP version.
    pub async fn apply_global_php_version(&self) -> AppResult<serde_json::Value> {
        self.reconcile()?;
        let store = self.store()?;
        let targets: Vec<String> = store
            .websites()
            .iter()
            .filter(|website| website.php_version.is_none())
            .map(|website| website.id.clone())
            .collect();

        let mut updated = Vec::new();
        let mut failed = Vec::new();
        for id in targets {
            let Some(website) = store.get(&id).cloned() else {
                continue;
            };
            let input = WebsiteInput {
                name: website.name.clone(),
                domain: website.domain.clone(),
                project_path: website.project_path.clone(),
                document_root: Some(website.document_root.clone()),
                project_type: Some(website.project_type.as_str().to_string()),
                php_version: None,
            };
            match self.update(&id, &input).await {
                Ok(report) if report.success => updated.push(website.name),
                Ok(report) => failed.push(format!(
                    "{}: {}",
                    website.name,
                    report
                        .message
                        .unwrap_or_else(|| "the change did not apply".into())
                )),
                Err(error) => failed.push(format!("{}: {}", website.name, error)),
            }
        }

        Ok(serde_json::json!({
            "updated": updated,
            "failed": failed,
            "total": store.len(),
        }))
    }

    fn writable_dirs(&self, project: &Path) -> Vec<String> {
        project::inspect(project)
            .map(|inspection| inspection.writable_dirs)
            .unwrap_or_default()
    }

    pub fn context(&self, existing_config: Option<String>) -> AppResult<SiteContext> {
        self.context_with_php(existing_config, None)
    }

    /// Build the plan context for a website, pointed at the php-fpm pool its
    /// PHP version resolves to.
    pub fn context_with_php(
        &self,
        existing_config: Option<String>,
        website_php: Option<&str>,
    ) -> AppResult<SiteContext> {
        let resolution = self.php_resolution(website_php);
        Ok(SiteContext {
            paths: self.paths.clone(),
            apache_user: self.apache_user(),
            home: std::env::var_os("HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_default(),
            php_fpm_socket: resolution.socket.clone(),
            // Only record a runtime when Apache really proxies to that pool.
            // The selector (not the bare version) is stored so recovery can
            // resolve it again.
            php_version: resolution
                .socket
                .as_ref()
                .and(resolution.effective_id.clone()),
            selinux: self.selinux_mode(),
            hosts_text: self.hosts_text()?,
            existing_config,
            writable_dirs: Vec::new(),
        })
    }

    fn context_for(&self, project: &Path, website_php: Option<&str>) -> AppResult<SiteContext> {
        let mut context = self.context_with_php(None, website_php)?;
        context.writable_dirs = self.writable_dirs(project);
        Ok(context)
    }

    // ------------------------------------------------------------- reading

    pub fn views(&self) -> AppResult<Vec<WebsiteView>> {
        self.reconcile()?;
        let store = self.store()?;
        let hosts = self.hosts_text()?;
        Ok(store
            .websites()
            .iter()
            .map(|website| WebsiteView::build(website.clone(), &self.paths, &hosts))
            .collect())
    }

    pub fn website_view(&self, id: &str) -> AppResult<WebsiteView> {
        self.reconcile()?;
        let store = self.store()?;
        let website = store
            .get(id)
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?
            .clone();
        let hosts = self.hosts_text()?;
        Ok(WebsiteView::build(website, &self.paths, &hosts))
    }

    /// Parse a live VirtualHost file, for the details page.
    pub fn virtualhost(&self, domain: &str) -> AppResult<Option<ParsedVHost>> {
        let path = self.paths.apache_conf_dir.join(format!("{domain}.conf"));
        let Some(text) = servora_core::storage::read_to_string_opt(&path)? else {
            return Ok(None);
        };
        Ok(Some(virtualhost::parse(
            path.file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("site.conf"),
            &text,
        )))
    }

    pub fn inspect_project(&self, path: &Path) -> AppResult<ProjectInspection> {
        Ok(project::inspect(path)?)
    }

    pub fn conflicts(
        &self,
        input: &WebsiteInput,
        ignore: Option<&str>,
    ) -> AppResult<ConflictReport> {
        let resolved = input.resolve()?;
        let store = self.store()?;
        let context = self.context_for(&resolved.project_path, resolved.php_version.as_deref())?;
        Ok(check_conflicts(&resolved, &store, &context, ignore))
    }

    pub fn validate_domain(&self, domain: &str) -> AppResult<serde_json::Value> {
        let store = self.store()?;
        let hosts = self.hosts_text()?;
        match servora_core::domain::DomainName::parse(domain) {
            Ok(parsed) => {
                let taken = store.domain_taken(parsed.as_str(), None);
                let hosts_state = HostsFile::parse(&hosts).state(parsed.as_str());
                Ok(serde_json::json!({
                    "valid": true,
                    "domain": parsed.as_str(),
                    "isLocalDevelopment": parsed.is_local_development(),
                    "suffix": parsed.local_suffix(),
                    "url": parsed.url(),
                    "takenByServora": taken,
                    "hostsState": hosts_state,
                }))
            }
            Err(error) => Ok(serde_json::json!({
                "valid": false,
                "domain": domain,
                "message": error.to_string(),
                "hint": error.hint(),
            })),
        }
    }

    pub fn managed_domains(&self) -> AppResult<serde_json::Value> {
        self.reconcile()?;
        let hosts = HostsFile::parse(&self.hosts_text()?);
        let store = self.store()?;
        let mut domains = Vec::new();
        for entry in hosts.entries() {
            // Unmanaged lines are listed too (read-only) so the page can show
            // what other tools own; only Servora's own block is ever rewritten.
            let website = entry
                .website
                .as_deref()
                .and_then(|id| store.get(id))
                .or_else(|| store.by_domain(&entry.domain));
            domains.push(serde_json::json!({
                "domain": entry.domain,
                "ip": entry.ip,
                "website": website.map(|w| w.name.clone()),
                "websiteId": website.map(|w| w.id.clone()),
                "managed": entry.managed,
                "line": entry.line,
            }));
        }
        Ok(serde_json::json!({
            "domains": domains,
            "hostsPath": self.paths.hosts_file.display().to_string(),
            "servoraWebsites": store.websites().iter().map(|w| serde_json::json!({
                "domain": w.domain,
                "website": w.name,
                "websiteId": w.id,
            })).collect::<Vec<_>>(),
        }))
    }

    // ---------------------------------------------------------- operations

    pub async fn create(&self, input: &WebsiteInput) -> AppResult<SiteOperationReport> {
        let resolved = input.resolve()?;
        let mut store = self.store()?;

        let context = self.context_for(&resolved.project_path, resolved.php_version.as_deref())?;
        let conflicts = check_conflicts(&resolved, &store, &context, None);
        if conflicts.name_taken {
            return Err(AppError::from(servora_core::CoreError::Duplicate(
                resolved.name.clone(),
            )));
        }
        if conflicts.domain_taken {
            return Err(AppError::from(servora_core::CoreError::Duplicate(
                resolved.domain.to_string(),
            )));
        }

        let plan = create_plan(&resolved, &context)?;
        let outcome = self.run(&plan).await?;

        let mut report = SiteOperationReport {
            operation: "create".into(),
            website_id: Some(resolved.id.clone()),
            website_name: Some(resolved.name.clone()),
            success: outcome.success,
            warnings: outcome.warnings.clone(),
            outcome: Some(outcome.clone()),
            website: None,
            message: outcome.failure_message(),
        };

        if let Some(warning) = self.php_resolution(resolved.php_version.as_deref()).warning {
            report.warnings.push(warning);
        }

        if outcome.success {
            let record = WebsiteStore::new_record(&resolved, WebsiteOrigin::Created, now_ms());
            store.insert(record.clone())?;
            store.save()?;
            report.website = Some(record);
            report.warnings.extend(conflicts.warnings);
        }
        self.record_history("create", &resolved.name, outcome.success, &outcome);
        Ok(report)
    }

    pub async fn update(&self, id: &str, input: &WebsiteInput) -> AppResult<SiteOperationReport> {
        self.reconcile()?;
        let existing = self
            .store()?
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;
        let resolved = input.resolve()?;
        let mut store = self.store()?;

        let context = self.context_for(&resolved.project_path, resolved.php_version.as_deref())?;
        let conflicts = check_conflicts(&resolved, &store, &context, Some(&existing.id));
        if conflicts.name_taken {
            return Err(AppError::from(servora_core::CoreError::Duplicate(
                resolved.name.clone(),
            )));
        }
        if conflicts.domain_taken {
            return Err(AppError::from(servora_core::CoreError::Duplicate(
                resolved.domain.to_string(),
            )));
        }

        let plan = update_plan(&existing, &resolved, &context)?;
        let outcome = self.run(&plan).await?;

        let mut report = SiteOperationReport {
            operation: "update".into(),
            website_id: Some(existing.id.clone()),
            website_name: Some(resolved.name.clone()),
            success: outcome.success,
            warnings: outcome.warnings.clone(),
            outcome: Some(outcome.clone()),
            website: None,
            message: outcome.failure_message(),
        };

        if let Some(warning) = self.php_resolution(resolved.php_version.as_deref()).warning {
            report.warnings.push(warning);
        }

        if outcome.success {
            let updated = Website {
                id: existing.id.clone(),
                name: resolved.name.clone(),
                domain: resolved.domain.to_string(),
                project_path: resolved.project_path.display().to_string(),
                document_root: resolved.document_root.display().to_string(),
                project_type: resolved.project_type,
                php_version: resolved.php_version.clone(),
                origin: existing.origin,
                created_at_ms: existing.created_at_ms,
                updated_at_ms: now_ms(),
            };
            store.replace(updated.clone())?;
            store.save()?;
            report.website = Some(updated);
        }
        self.record_history("update", &resolved.name, outcome.success, &outcome);
        Ok(report)
    }

    /// Pin (or unpin, with `None`) the PHP runtime of one website.
    ///
    /// The whole record is replayed through the normal update plan, so the
    /// VirtualHost, the marker and the FastCGI socket stay in sync.
    pub async fn set_php_version(
        &self,
        id: &str,
        php_version: Option<String>,
    ) -> AppResult<SiteOperationReport> {
        self.reconcile()?;
        let existing = self
            .store()?
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;

        let php_version = match php_version.as_deref() {
            Some(raw) => php::validate_selector(raw)?,
            None => None,
        };

        let input = WebsiteInput {
            name: existing.name.clone(),
            domain: existing.domain.clone(),
            project_path: existing.project_path.clone(),
            document_root: Some(existing.document_root.clone()),
            project_type: Some(existing.project_type.as_str().to_string()),
            php_version,
        };
        self.update(id, &input).await
    }

    /// What the domain editor needs to know about a project's `.env`.
    ///
    /// Read-only: it never creates or edits the file, it only reports whether a
    /// `APP_URL` line exists and what it currently holds, so the UI can offer
    /// the option honestly (and hide it when there is nothing to update).
    /// Open the project directory of one website in the desktop file manager.
    ///
    /// Only a path already stored for a Servora website is passed to
    /// `xdg-open`, the process runs as the logged-in user (never root) and no
    /// shell is involved, so there is nothing here a compromised page could use
    /// to reach the rest of the filesystem.
    pub fn open_project_folder(&self, id: &str) -> AppResult<String> {
        let store = self.store()?;
        let website = store
            .get(id)
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;
        let path = website.project();
        if !path.is_dir() {
            return Err(AppError::from(servora_core::CoreError::NotFound(format!(
                "the project directory {}",
                path.display()
            ))));
        }
        std::process::Command::new("xdg-open")
            .arg(&path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|error| {
                AppError::from(servora_core::CoreError::Storage(format!(
                    "the file manager could not be started: {error}"
                )))
            })?;
        Ok(path.display().to_string())
    }

    pub fn env_view(&self, id: &str) -> AppResult<serde_json::Value> {
        let store = self.store()?;
        let website = store
            .get(id)
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;
        let path = envfile::env_path(&website.project());
        let exists = path.exists();
        let contents = if exists {
            std::fs::read_to_string(&path).ok()
        } else {
            None
        };
        let app_url = contents.as_deref().and_then(envfile::app_url);
        Ok(serde_json::json!({
            "website": website.name,
            "projectPath": website.project_path,
            "projectType": website.project_type.as_str(),
            "path": path.display().to_string(),
            "exists": exists,
            "readable": contents.is_some(),
            "appUrl": app_url,
            "suggested": website.url(),
        }))
    }

    pub async fn rename(
        &self,
        id: &str,
        domain: &str,
        update_env: bool,
    ) -> AppResult<SiteOperationReport> {
        self.reconcile()?;
        let existing = self
            .store()?
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;
        let input = WebsiteInput {
            name: existing.name.clone(),
            domain: domain.to_string(),
            project_path: existing.project_path.clone(),
            document_root: Some(existing.document_root.clone()),
            project_type: Some(existing.project_type.as_str().to_string()),
            php_version: existing.php_version.clone(),
        };
        let mut report = self.update(id, &input).await?;
        report.operation = "rename".into();

        // The VirtualHost, hosts entry and record are already consistent; a
        // failure here is reported as a warning and never rolls the rename back.
        if report.success && update_env {
            match self.update_app_url(id) {
                Ok(Some((path, url))) => report.warnings.push(format!(
                    "`APP_URL` in {} now points at {url}",
                    path.display()
                )),
                Ok(None) => report.warnings.push(
                    "`.env` already had the right `APP_URL`; nothing was written".to_string(),
                ),
                Err(error) => report.warnings.push(format!(
                    "the domain changed but `.env` was not updated: {error}"
                )),
            }
        }
        Ok(report)
    }

    /// Point the project's `APP_URL` at the domain stored for `id`.
    ///
    /// Returns the file that was written, or `None` when it already held the
    /// right value. The file is rewritten in place so its inode, ownership,
    /// mode and SELinux label stay untouched.
    fn update_app_url(&self, id: &str) -> AppResult<Option<(std::path::PathBuf, String)>> {
        let store = self.store()?;
        let website = store
            .get(id)
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;
        let path = envfile::env_path(&website.project());
        let url = website.url();
        let contents = std::fs::read_to_string(&path).map_err(|error| {
            AppError::from(servora_core::CoreError::Storage(format!(
                "could not read {}: {error}",
                path.display()
            )))
        })?;
        let Some(updated) = envfile::set_app_url(&contents, &url) else {
            return Ok(None);
        };
        std::fs::write(&path, updated).map_err(|error| {
            AppError::from(servora_core::CoreError::Storage(format!(
                "could not write {}: {error}",
                path.display()
            )))
        })?;
        Ok(Some((path, url)))
    }

    pub async fn remove(&self, id: &str) -> AppResult<SiteOperationReport> {
        self.reconcile()?;
        let mut store = self.store()?;
        let website = store
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::from(servora_core::CoreError::NotFound(id.to_string())))?;

        let context = self.context(None)?;
        let plan = remove_plan(&website, &context)?;
        let outcome = self.run(&plan).await?;

        let mut report = SiteOperationReport {
            operation: "remove".into(),
            website_id: Some(website.id.clone()),
            website_name: Some(website.name.clone()),
            success: outcome.success,
            warnings: outcome.warnings.clone(),
            outcome: Some(outcome.clone()),
            website: None,
            message: outcome.failure_message(),
        };

        if outcome.success {
            store.remove(&website.id)?;
            store.save()?;
            report.warnings.push(
                "source files, database contents and databases were left untouched; the ACLs and SELinux rules Servora added were removed".to_string(),
            );
        }
        self.record_history("remove", &website.name, outcome.success, &outcome);
        Ok(report)
    }

    // ----------------------------------------------------------- migration

    pub fn preview_migration(&self) -> AppResult<MigrationScan> {
        let store = self.store()?;
        let hosts = self.hosts_text()?;
        Ok(migration::scan(&self.paths, &hosts, &store)?)
    }

    pub async fn import(&self, domains: &[String]) -> AppResult<ImportReport> {
        let scan = self.preview_migration()?;
        let mut report = ImportReport {
            imported: Vec::new(),
            skipped: Vec::new(),
            failed: Vec::new(),
        };

        for domain in domains {
            let Some(candidate) = scan
                .candidates
                .iter()
                .find(|candidate| candidate.domain.eq_ignore_ascii_case(domain))
            else {
                report
                    .skipped
                    .push(format!("{domain}: not found or not importable"));
                continue;
            };
            if !candidate.importable {
                report.skipped.push(format!(
                    "{}: {}",
                    candidate.domain,
                    candidate.warnings.join("; ")
                ));
                continue;
            }

            match self.import_one(candidate).await {
                Ok(operation) if operation.success => report.imported.push(operation),
                Ok(operation) => report.failed.push(operation),
                Err(error) => report
                    .skipped
                    .push(format!("{}: {}", candidate.domain, error)),
            }
        }

        Ok(report)
    }

    async fn import_one(&self, candidate: &MigrationCandidate) -> AppResult<SiteOperationReport> {
        let mut store = self.store()?;

        // Resolve a free name for the record.
        let base = candidate.name.clone();
        let mut name = base.clone();
        let mut counter = 2;
        while store.name_taken(&name, None) {
            name = format!("{base}-{counter}");
            counter += 1;
        }

        let project_path = Path::new(&candidate.project_path);
        let context = self.context_for(project_path, None)?;
        let existing =
            servora_core::storage::read_to_string_opt(Path::new(&candidate.config_path))?;
        let mut context = context;
        context.existing_config = existing;

        let plan = migration::import_plan(candidate, &name, &context)?;
        let outcome = self.run(&plan).await?;

        let mut report = SiteOperationReport {
            operation: "import".into(),
            website_id: Some(servora_core::website::slug(&name)),
            website_name: Some(name.clone()),
            success: outcome.success,
            warnings: outcome.warnings.clone(),
            outcome: Some(outcome.clone()),
            website: None,
            message: outcome.failure_message(),
        };

        if outcome.success {
            let resolved = ResolvedWebsite {
                id: servora_core::website::slug(&name),
                name: name.clone(),
                domain: servora_core::domain::DomainName::parse(&candidate.domain)?,
                project_path: std::path::PathBuf::from(&candidate.project_path),
                document_root: std::path::PathBuf::from(&candidate.document_root),
                project_type: candidate.project_type,
                php_version: None,
            };
            let record =
                WebsiteStore::new_record(&resolved, WebsiteOrigin::ImportedSiteForge, now_ms());
            store.insert(record.clone())?;
            store.save()?;

            let mut log = MigrationLog::load(&self.paths.migrations_file())?;
            log.record(MigrationRecord {
                imported_at_ms: now_ms(),
                name: name.clone(),
                domain: candidate.domain.clone(),
                source: candidate.owner.clone(),
                config_path: candidate.config_path.clone(),
            });
            log.save(&self.paths.migrations_file())?;
            report.website = Some(record);
        }
        self.record_history("import", &name, outcome.success, &outcome);
        Ok(report)
    }

    // --------------------------------------------------------- diagnostics

    pub fn diagnostics(&self) -> AppResult<DiagnosticsReport> {
        Ok(diagnostics::report(
            &servora_core::plan::LocalSystem,
            &self.paths,
        ))
    }

    pub fn environment(&self) -> AppResult<EnvironmentReport> {
        Ok(diagnostics::environment(
            &servora_core::plan::LocalSystem,
            &self.paths,
        ))
    }

    /// `apachectl configtest` without touching any file.
    pub fn validate_apache(&self) -> AppResult<serde_json::Value> {
        use servora_core::plan::SystemOps;
        let output = servora_core::plan::LocalSystem.run("apachectl", &["configtest".into()])?;
        Ok(serde_json::json!({
            "valid": output.success,
            "output": if output.stderr.trim().is_empty() { output.stdout } else { output.stderr },
        }))
    }

    /// Reload Apache through the helper (needs authorization).
    pub async fn reload_apache(&self) -> AppResult<PlanOutcome> {
        let plan = Plan::new("reload-apache", None)
            .push(servora_core::plan::Step::new(
                "configtest",
                "validate the Apache configuration",
                servora_core::plan::StepAction::ApacheConfigTest,
            ))
            .push(servora_core::plan::Step::new(
                "reload",
                "reload Apache",
                servora_core::plan::StepAction::ReloadHttpd,
            ));
        self.run(&plan).await
    }

    // ------------------------------------------------------------- helpers

    async fn run(&self, plan: &Plan) -> AppResult<PlanOutcome> {
        plan.validate(&self.paths)?;
        let outcome = privileged::apply(plan, &self.paths.helper_path).await?;
        if !outcome.success {
            logging::warn(&format!(
                "{} failed: {}",
                plan.operation,
                outcome.failure_message().unwrap_or_default()
            ));
        }
        Ok(outcome)
    }

    fn record_history(&self, operation: &str, website: &str, success: bool, outcome: &PlanOutcome) {
        let summary = if success {
            format!("{} steps completed", outcome.steps.len())
        } else {
            outcome.failure_message().unwrap_or_default()
        };
        self.append_history(operation, website, success, &summary);
    }

    fn append_history(&self, operation: &str, website: &str, success: bool, summary: &str) {
        let mut entries = self.history();
        entries.push(HistoryEntry {
            at_ms: now_ms(),
            operation: operation.to_string(),
            website: website.to_string(),
            success,
            summary: summary.to_string(),
        });
        if entries.len() > 200 {
            let start = entries.len() - 200;
            entries.drain(0..start);
        }
        let path = self.paths.history_file();
        if let Ok(json) = serde_json::to_string_pretty(&entries) {
            let _ = servora_core::storage::write_atomic(&path, &json);
        }
    }

    /// Operation history, newest first.
    pub fn history(&self) -> Vec<HistoryEntry> {
        let path = self.paths.history_file();
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let mut entries: Vec<HistoryEntry> = serde_json::from_str(&text).unwrap_or_default();
        entries.sort_by_key(|entry| entry.at_ms);
        entries.reverse();
        entries
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn service(tag: &str) -> SiteService {
        let root = std::env::temp_dir().join(format!("servora-sites-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("etc/httpd/conf.d")).unwrap();
        fs::write(root.join("etc/hosts"), "127.0.0.1 localhost\n").unwrap();
        let project = root.join("Work/e-perpus");
        fs::create_dir_all(project.join("public")).unwrap();
        fs::create_dir_all(project.join("storage")).unwrap();
        fs::write(project.join("artisan"), "x").unwrap();
        fs::write(project.join("public/index.php"), "<?php").unwrap();
        SiteService::with_paths(Paths::default().with_root(&root))
    }

    fn input(service: &SiteService) -> WebsiteInput {
        let project = service
            .paths()
            .data_dir
            .parent()
            .unwrap()
            .join("Work/e-perpus");
        WebsiteInput {
            name: "e-perpus".into(),
            domain: "e-perpus.test".into(),
            project_path: project.display().to_string(),
            document_root: None,
            project_type: None,
            php_version: None,
        }
    }

    #[test]
    fn a_servora_configuration_without_a_record_is_adopted_back() {
        // The situation the user hit: the VirtualHost and the hosts entry exist,
        // the stored record does not (it was deleted with the data directory).
        let service = service("reconcile");
        let project = service
            .paths()
            .data_dir
            .parent()
            .unwrap()
            .join("Work/e-perpus");
        let domain = servora_core::domain::DomainName::parse("e-perpus.test").unwrap();
        let config = servora_core::virtualhost::render(&servora_core::virtualhost::VHostSpec {
            website: "e-perpus".into(),
            domain: domain.clone(),
            project_path: project.clone(),
            document_root: project.join("public"),
            project_type: servora_core::project::ProjectType::Laravel,
            php_fpm_socket: None,
            php_version: None,
        });
        fs::write(
            service
                .paths()
                .apache_conf_dir
                .join(servora_core::virtualhost::config_file_name(&domain)),
            config,
        )
        .unwrap();
        assert!(service.store().unwrap().websites().is_empty());

        let views = service.views().unwrap();
        assert_eq!(views.len(), 1, "the configuration must be listed");
        let view = &views[0];
        assert_eq!(view.website.name, "e-perpus");
        assert_eq!(view.website.domain, "e-perpus.test");
        assert_eq!(view.website.project_path, project.display().to_string());
        assert_eq!(
            view.website.origin,
            Some(servora_core::website::WebsiteOrigin::Recovered)
        );
        // The hosts entry is missing, so the state says exactly that.
        assert_eq!(view.state, "hosts-missing");

        // The adoption is persisted: a second read does not duplicate it, and the
        // Domain manager can now match the domain to a website.
        assert_eq!(service.store().unwrap().len(), 1);
        assert_eq!(service.views().unwrap().len(), 1);
        assert!(service.reconcile().unwrap() == 0);
        assert_eq!(service.history()[0].operation, "recover");
    }

    #[test]
    fn empty_store_starts_with_no_websites() {
        let service = service("empty");
        assert!(service.views().unwrap().is_empty());
        assert!(service.history().is_empty());
    }

    #[test]
    fn projects_are_inspected_and_conflicts_detected() {
        let service = service("inspect");
        let inspection = service
            .inspect_project(Path::new(&input(&service).project_path))
            .unwrap();
        assert_eq!(
            inspection.project_type,
            servora_core::project::ProjectType::Laravel
        );
        assert!(inspection.document_root.unwrap().ends_with("public"));

        let conflicts = service.conflicts(&input(&service), None).unwrap();
        assert!(!conflicts.blocking);
        assert!(!conflicts.config_exists);
    }

    #[test]
    fn domain_validation_reports_specifics() {
        let service = service("domain");
        let valid = service.validate_domain("e-perpus.test").unwrap();
        assert_eq!(valid["valid"], true);
        assert_eq!(valid["isLocalDevelopment"], true);

        let invalid = service.validate_domain("not a domain").unwrap();
        assert_eq!(invalid["valid"], false);
        assert!(invalid["message"].as_str().unwrap().contains("valid"));
    }

    #[test]
    fn managed_domains_reflect_the_hosts_block() {
        let service = service("domains");
        let hosts = HostsFile::parse(&service.hosts_text().unwrap()).with_domain(
            "e-perpus.test",
            "e-perpus",
            servora_core::hosts::DEFAULT_LOCAL_IP,
        );
        fs::write(service.paths().hosts_file.clone(), hosts).unwrap();

        let payload = service.managed_domains().unwrap();
        let domains = payload["domains"].as_array().unwrap();
        let managed: Vec<&serde_json::Value> = domains
            .iter()
            .filter(|entry| entry["managed"] == serde_json::Value::Bool(true))
            .collect();
        assert_eq!(managed.len(), 1);
        assert_eq!(managed[0]["domain"], "e-perpus.test");
        // The localhost line stays in the payload, flagged as not Servora's.
        assert!(domains.iter().any(|entry| entry["managed"] == false));
    }

    #[test]
    fn diagnostics_and_environment_run_without_side_effects() {
        let service = service("diagnostics");
        let report = service.diagnostics().unwrap();
        assert!(!report.checks.is_empty());
        let environment = service.environment().unwrap();
        assert!(environment
            .components
            .iter()
            .any(|component| component.id == "apache-installed"));
    }

    #[test]
    fn missing_helper_fails_website_creation_with_a_typed_error() {
        let service = service("nohelper");
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let error = runtime
            .block_on(service.create(&input(&service)))
            .unwrap_err();
        assert_eq!(error.code(), crate::error::codes::HELPER_MISSING);
        // Nothing was written and no record was stored.
        assert!(service.views().unwrap().is_empty());
        assert!(!service
            .paths()
            .apache_conf_dir
            .join("e-perpus.test.conf")
            .exists());
    }

    #[test]
    fn pinning_a_php_version_rejects_bad_input_before_touching_the_system() {
        let service = service("php-select");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        // Unknown website: reported as not found, no plan is built.
        let missing = runtime.block_on(service.set_php_version("nope", Some("system".into())));
        assert!(missing.is_err());

        let mut store = service.store().unwrap();
        let resolved = ResolvedWebsite {
            id: "e-perpus".into(),
            name: "e-perpus".into(),
            domain: servora_core::domain::DomainName::parse("e-perpus.test").unwrap(),
            project_path: std::path::PathBuf::from(&input(&service).project_path),
            document_root: std::path::PathBuf::from(&input(&service).project_path).join("public"),
            project_type: servora_core::project::ProjectType::Laravel,
            php_version: None,
        };
        store
            .insert(WebsiteStore::new_record(
                &resolved,
                WebsiteOrigin::Created,
                now_ms(),
            ))
            .unwrap();
        store.save().unwrap();

        // A selector that could escape the pattern is refused up front.
        let bad =
            runtime.block_on(service.set_php_version("e-perpus", Some("8.2; rm -rf /".into())));
        let error = bad.err().expect("an invalid selector must be rejected");
        assert_eq!(error.code(), servora_core::errors::codes::INVALID_INPUT);
        assert_eq!(
            service
                .store()
                .unwrap()
                .get("e-perpus")
                .unwrap()
                .php_version,
            None
        );

        fs::remove_dir_all(service.paths().data_dir.parent().unwrap()).ok();
    }

    #[test]
    fn only_detected_runtimes_can_start_a_pool() {
        let service = service("pool-unit");
        let error = service
            .php_pool_unit("not-a-runtime")
            .expect_err("an unknown runtime must be refused");
        assert_eq!(error.code(), servora_core::errors::codes::NOT_FOUND);

        // phpenv entries have no unit: they must be refused with an explanation.
        let inventory = service.php_inventory();
        if let Some(phpenv) = inventory
            .runtimes
            .iter()
            .find(|runtime| runtime.source == servora_core::php::PhpSource::Phpenv)
        {
            let error = service
                .php_pool_unit(&phpenv.id)
                .expect_err("phpenv pools are not units");
            assert_eq!(error.code(), servora_core::errors::codes::UNSUPPORTED);
            assert!(error.to_string().contains("by hand"));
        }

        fs::remove_dir_all(service.paths().data_dir.parent().unwrap()).ok();
    }

    #[test]
    fn website_view_serialises_the_shape_the_frontend_expects() {
        let service = service("contract");
        let mut store = service.store().unwrap();
        let resolved = ResolvedWebsite {
            id: "e-perpus".into(),
            name: "e-perpus".into(),
            domain: servora_core::domain::DomainName::parse("e-perpus.test").unwrap(),
            project_path: std::path::PathBuf::from(&input(&service).project_path),
            document_root: std::path::PathBuf::from(&input(&service).project_path).join("public"),
            project_type: servora_core::project::ProjectType::Laravel,
            php_version: None,
        };
        let record = WebsiteStore::new_record(&resolved, WebsiteOrigin::Created, now_ms());
        store.insert(record).unwrap();
        store.save().unwrap();

        let views = service.views().unwrap();
        let json = serde_json::to_value(&views[0]).unwrap();

        for key in [
            "id",
            "name",
            "domain",
            "projectPath",
            "documentRoot",
            "projectType",
            "origin",
            "createdAtMs",
            "updatedAtMs",
            "url",
            "state",
            "status",
        ] {
            assert!(json.get(key).is_some(), "missing key {key} in {json}");
        }
        assert_eq!(json["url"], "http://e-perpus.test");
        assert_eq!(json["state"], "config-missing");
        assert_eq!(json["status"]["hostsState"]["state"], "absent");
        assert_eq!(json["status"]["configExists"], false);
        assert!(json["status"]["warnings"].as_array().unwrap().len() >= 2);
    }

    #[test]
    fn import_report_serialises_expected_keys() {
        let report = ImportReport {
            imported: Vec::new(),
            skipped: vec!["a.test: not found".into()],
            failed: Vec::new(),
        };
        let json = serde_json::to_value(&report).unwrap();
        assert!(json.get("imported").is_some());
        assert!(json.get("skipped").is_some());
        assert!(json.get("failed").is_some());
    }

    #[test]
    fn preview_reports_importable_siteforge_sites() {
        let service = service("preview");
        let project = service
            .paths()
            .data_dir
            .parent()
            .unwrap()
            .join("Work/e-perpus");
        fs::write(
            service.paths().apache_conf_dir.join("e-perpus.test.conf"),
            format!(
                "# Managed by siteForge\n<VirtualHost *:80>\n    ServerName e-perpus.test\n    DocumentRoot \"{}/public\"\n</VirtualHost>\n",
                project.display()
            ),
        )
        .unwrap();
        fs::write(
            service.paths().hosts_file.clone(),
            "127.0.0.1 localhost\n127.0.0.1 e-perpus.test\n",
        )
        .unwrap();

        let scan = service.preview_migration().unwrap();
        assert_eq!(scan.candidates.len(), 1);
        let candidate = &scan.candidates[0];
        assert_eq!(candidate.name, "e-perpus");
        assert!(candidate.importable);
        assert_eq!(candidate.owner, "managed by siteForge");
    }

    #[test]
    fn managed_domains_lists_foreign_hosts_lines_read_only() {
        // The page must be able to show what another tool owns, because those
        // lines are never rewritten by Servora.
        let service = service("domains-list");
        fs::write(
            service.paths().hosts_file.clone(),
            "127.0.0.1 localhost\n127.0.0.1 other-tool.test\n# BEGIN SERVORA MANAGED DOMAINS\n127.0.0.1 e-perpus.test e-perpus\n# END SERVORA MANAGED DOMAINS\n",
        )
        .unwrap();

        let payload = service.managed_domains().unwrap();
        let domains = payload["domains"].as_array().unwrap();
        let foreign = domains
            .iter()
            .find(|entry| entry["domain"] == "other-tool.test")
            .expect("the foreign line must be listed");
        assert_eq!(foreign["managed"], false);
        assert!(foreign["websiteId"].is_null());

        let owned = domains
            .iter()
            .find(|entry| entry["domain"] == "e-perpus.test")
            .expect("the managed line must be listed");
        assert_eq!(owned["managed"], true);
    }

    #[test]
    fn updating_app_url_rewrites_only_that_key() {
        let service = service("app-url");
        let root = service.paths().data_dir.parent().unwrap().to_path_buf();
        let project = root.join("Work/e-perpus");
        let env = project.join(".env");
        fs::write(
            &env,
            "APP_NAME=e-perpus\nAPP_URL =http://old.test\nAPP_DEBUG=true\n",
        )
        .unwrap();

        let mut store = service.store().unwrap();
        store
            .upsert(Website {
                id: "e-perpus".into(),
                name: "e-perpus".into(),
                domain: "e-perpus.test".into(),
                project_path: project.display().to_string(),
                document_root: project.join("public").display().to_string(),
                project_type: servora_core::project::ProjectType::Laravel,
                php_version: None,
                origin: None,
                created_at_ms: 0,
                updated_at_ms: 0,
            })
            .unwrap();
        store.save().unwrap();

        // Read-only inspection first: the file must not change yet.
        let view = service.env_view("e-perpus").unwrap();
        assert_eq!(view["exists"], true);
        assert_eq!(view["appUrl"], "http://old.test");
        assert_eq!(view["suggested"], "http://e-perpus.test");

        let before = fs::metadata(&env).unwrap();
        assert!(service.update_app_url("e-perpus").unwrap().is_some());
        assert_eq!(
            fs::read_to_string(&env).unwrap(),
            "APP_NAME=e-perpus\nAPP_URL =http://e-perpus.test\nAPP_DEBUG=true\n"
        );

        // The write is in place, so mode and inode (and with them the SELinux
        // label) survive.
        let after = fs::metadata(&env).unwrap();
        assert_eq!(before.permissions().mode(), after.permissions().mode());

        // Nothing to do the second time: no rewrite, no warning.
        assert!(service.update_app_url("e-perpus").unwrap().is_none());
    }
}
