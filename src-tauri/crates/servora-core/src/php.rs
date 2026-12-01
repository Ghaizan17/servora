//! PHP runtime discovery and selection.
//!
//! Servora discovers the PHP runtimes that exist on the machine — and can install
//! a missing one through the privileged helper (`dnf install -y` with an
//! allowlisted package set). It then decides which FastCGI socket Apache should
//! proxy to:
//!
//! * the distribution packages (`php-fpm`, socket `/run/php-fpm/www.sock`),
//! * parallel Remi packages (`php82-php-fpm`, `php83-php-fpm`, …), which live
//!   under `/var/opt/remi/phpXY`,
//! * [phpenv](https://github.com/phpenv/phpenv) builds, which are CLI only unless
//!   one of their own `php-fpm` pools is running; those are listed but cannot
//!   serve the web until a pool socket exists.
//!
//! The module is pure apart from reading the filesystem and asking a binary for
//! its version, so every decision can be tested against a temporary root.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::errors::{CoreError, CoreResult};

/// Socket created by the distribution's `php-fpm` service.
pub const SYSTEM_SOCKET: &str = "/run/php-fpm/www.sock";

/// Where a runtime comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PhpSource {
    /// The distribution package that owns `php-fpm.service`.
    System,
    /// Parallel packages from the Remi repository (`php82-php-fpm`).
    Remi,
    /// A phpenv build under `~/.phpenv/versions`.
    Phpenv,
}

impl PhpSource {
    pub fn label(&self) -> &'static str {
        match self {
            PhpSource::System => "system php-fpm",
            PhpSource::Remi => "Remi PHP",
            PhpSource::Phpenv => "phpenv",
        }
    }
}

/// One PHP installation Servora can point a website at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpRuntime {
    /// Stable selector stored in the settings and in each website record.
    pub id: String,
    /// Human readable version, e.g. `8.3.12` or `system default`.
    pub version: String,
    pub source: PhpSource,
    pub label: String,
    /// `php` CLI used by this runtime, when it could be found.
    pub binary: Option<String>,
    /// `php-fpm` binary used by this runtime, when it could be found.
    pub fpm_binary: Option<String>,
    /// Unix socket Apache proxies PHP requests to.
    pub fpm_socket: Option<String>,
    /// True when the socket exists right now, i.e. the pool is running.
    pub pool_ready: bool,
    /// systemd unit that owns this pool (`php-fpm.service`,
    /// `php82-php-fpm.service`). `None` for phpenv, which is not a unit.
    pub unit: Option<String>,
    /// True when the unit file exists, so starting it is possible.
    pub unit_installed: bool,
    /// Packages `dnf remove` would take away again (empty for phpenv).
    #[serde(default)]
    pub removal_packages: Vec<String>,
    /// Extensions of [`REQUIRED_EXTENSIONS`] this build does not load, which is
    /// what turns a working vhost into an HTTP 500 ("undefined function
    /// mb_split"). Empty when the module list could not be read.
    #[serde(default)]
    pub missing_extensions: Vec<String>,
}

impl PhpRuntime {
    /// True when Apache can actually reach this runtime.
    pub fn can_serve(&self) -> bool {
        self.pool_ready && self.fpm_socket.is_some()
    }

    /// True when Servora can start the pool for this runtime.
    pub fn can_start(&self) -> bool {
        !self.pool_ready && self.unit_installed && self.unit.is_some()
    }
}

/// Refuse any unit that is not a php-fpm pool unit.
///
/// This is the second gate in front of systemd, next to [`crate::php`]'s
/// detection: a unit name is only accepted when it is `php-fpm.service` or the
/// versioned `php<digits>-php-fpm.service` shape.
pub fn is_pool_unit(unit: &str) -> bool {
    let unit = unit.trim();
    if unit == "php-fpm.service" {
        return true;
    }
    let Some(rest) = unit.strip_prefix("php") else {
        return false;
    };
    let Some(version) = rest.strip_suffix("-php-fpm.service") else {
        return false;
    };
    (2..=3).contains(&version.len()) && version.chars().all(|character| character.is_ascii_digit())
}

/// Unit name a parallel package would install for `php82`-style directory names.
fn pool_unit_for(directory: &str) -> Option<String> {
    version_from_dir_name(directory)?;
    Some(format!("{directory}-php-fpm.service"))
}

fn unit_exists(root: &Path, unit: &str) -> bool {
    [
        "/usr/lib/systemd/system",
        "/etc/systemd/system",
        "/run/systemd/system",
    ]
    .iter()
    .any(|directory| exists(&at(root, &format!("{directory}/{unit}"))))
}

/// One way to get a PHP runtime on this machine.
///
/// The PHP page installs packages itself; these recipes are the manual fallback
/// for anyone who would rather run the command in a terminal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpInstallHint {
    pub label: String,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Install recipes shown when no PHP runtime was detected.
pub fn install_hints() -> Vec<PhpInstallHint> {
    vec![
        PhpInstallHint {
            label: "Distribution PHP-FPM".to_string(),
            command: "sudo dnf install -y php php-fpm".to_string(),
            note: Some(
                "Installs the PHP Fedora ships plus `php-fpm.service`, the pool Apache proxies to."
                    .to_string(),
            ),
        },
        PhpInstallHint {
            label: "Several versions side by side (Remi)".to_string(),
            command: "sudo dnf install -y php82-php-fpm php83-php-fpm".to_string(),
            note: Some(
                "Enable the Remi repository first. Each package brings its own unit and pool socket, so websites can pin a version."
                    .to_string(),
            ),
        },
        PhpInstallHint {
            label: "phpenv (CLI versions)".to_string(),
            command: "phpenv install 8.4.1 && phpenv global 8.4.1".to_string(),
            note: Some(
                "phpenv builds are CLI only; a website can use one once its own php-fpm pool socket is running."
                    .to_string(),
            ),
        },
    ]
}

/// One copyable command of a [`PhpPoolRecipe`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpPoolStep {
    pub label: String,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Everything needed to turn a phpenv build into a system pool by hand.
///
/// Servora cannot do this itself: the build lives in a home directory, so it has
/// to be copied where SELinux lets a service execute it, and only root may write
/// the unit. The recipe is generated here (and tested) so the paths, the socket
/// and the unit name always match what detection looks for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpPoolRecipe {
    pub version: String,
    pub unit: String,
    pub socket: String,
    pub steps: Vec<PhpPoolStep>,
}

/// `8.5.11` → `8511`, used in unit names and runtime directories.
pub fn compact_version(version: &str) -> String {
    version.chars().filter(char::is_ascii_digit).collect()
}

/// Pool recipe for a phpenv build, given its `php-fpm` binary and version.
///
/// The socket is the path detection already watches
/// (`<version dir>/var/run/php-fpm.sock`), so once the recipe runs the runtime
/// turns pool-ready in Servora and can be pinned per website.
pub fn phpenv_pool_recipe(fpm_binary: &Path, version: &str) -> PhpPoolRecipe {
    let version_dir = fpm_binary
        .parent()
        .and_then(Path::parent)
        .map(|path| path.to_path_buf())
        .unwrap_or_else(|| PathBuf::from(format!("/opt/phpenv/{version}")));
    let version_dir = version_dir.display().to_string();
    let digits = compact_version(version);
    let unit = format!("servora-php{digits}-fpm.service");
    let socket = format!("{version_dir}/var/run/php-fpm.sock");
    let target = format!("/opt/servora/php/{version}");
    let conf = format!("/etc/servora/php/{version}-fpm.conf");
    let run_dir = format!("/run/servora-php{digits}-fpm");

    let steps = vec![
        PhpPoolStep {
            label: "1. Copy the build where a service may execute it".to_string(),
            command: format!(
                "sudo install -d -m 0755 /opt/servora/php\nsudo cp -a {version_dir} {target}\nsudo semanage fcontext -a -t bin_t '{target}/sbin(/.*)?'\nsudo semanage fcontext -a -t lib_t '{target}/(lib|lib64|libexec)(/.*)?'\nsudo restorecon -R {target}"
            ),
            note: Some(
                "A home directory is not a place a system service may run code from, so the tree is copied to /opt and labelled."
                    .to_string(),
            ),
        },
        PhpPoolStep {
            label: "2. Write the pool configuration".to_string(),
            command: format!(
                "sudo install -d /etc/servora/php\nsudo tee {conf} >/dev/null <<'CONF'\n[global]\npid = {run_dir}/php-fpm.pid\nerror_log = /var/log/servora-php{digits}-fpm.log\ndaemonize = yes\n\n[www]\nuser = apache\ngroup = apache\nlisten = {socket}\nlisten.owner = apache\nlisten.group = apache\nlisten.mode = 0660\nlisten.allowed_clients = 127.0.0.1\npm = dynamic\npm.max_children = 10\npm.start_servers = 2\npm.min_spare_servers = 1\npm.max_spare_servers = 3\ncatch_workers_output = yes\nCONF\nsudo install -d -o apache -g apache {version_dir}/var/run"
            ),
            note: Some(format!(
                "The socket is {socket}, the exact path Servora looks for."
            )),
        },
        PhpPoolStep {
            label: "3. Let SELinux allow Apache to use the socket".to_string(),
            command: format!(
                "sudo semanage fcontext -a -t httpd_var_run_t '{version_dir}/var/run(/.*)?'\nsudo restorecon -R {version_dir}/var/run"
            ),
            note: Some(
                "Without this label httpd cannot use a socket that lives under your home directory."
                    .to_string(),
            ),
        },
        PhpPoolStep {
            label: format!("4. Install the unit and start `{unit}`"),
            command: format!(
                "sudo tee /etc/systemd/system/{unit} >/dev/null <<'UNIT'\n[Unit]\nDescription=PHP {version} FPM pool (phpenv build)\nAfter=network.target\n\n[Service]\nType=forking\nPIDFile={run_dir}/php-fpm.pid\nRuntimeDirectory=servora-php{digits}-fpm\nRuntimeDirectoryMode=0755\nExecStart={target}/sbin/php-fpm --fpm-config {conf}\nExecReload=/bin/kill -USR2 $MAINPID\n\n[Install]\nWantedBy=multi-user.target\nUNIT\nsudo systemctl daemon-reload\nsudo systemctl enable --now {unit}"
            ),
            note: Some(format!(
                "Stop it later with `sudo systemctl disable --now {unit}`. Then press Reload here: the version shows its pool as ready."
            )),
        },
    ];

    PhpPoolRecipe {
        version: version.to_string(),
        unit,
        socket,
        steps,
    }
}

/// What phpenv looks like on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpenvInfo {
    pub available: bool,
    pub root: Option<String>,
    /// Version phpenv uses globally (`~/.phpenv/version`).
    pub global_version: Option<String>,
    pub versions: Vec<String>,
    pub note: Option<String>,
}

impl Default for PhpenvInfo {
    fn default() -> Self {
        Self {
            available: false,
            root: None,
            global_version: None,
            versions: Vec::new(),
            note: None,
        }
    }
}

/// PHP versions Servora knows how to install from the Remi packages.
///
/// This is a catalogue, not what is installed: [`catalog`] marks each entry with
/// the runtime that was actually detected.
pub const KNOWN_PHP_VERSIONS: [&str; 7] = ["7.4", "8.0", "8.1", "8.2", "8.3", "8.4", "8.5"];

/// One row of the version catalogue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpCatalogEntry {
    /// Short version, `8.2`, or `system` for the distribution package.
    pub version: String,
    /// Selector a website would pin (`system`, `remi-8.2`).
    pub selector: String,
    pub label: String,
    pub installed: bool,
    /// Full version reported by the installed runtime, `8.2.27`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_version: Option<String>,
    /// Runtime id, present only when installed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_id: Option<String>,
    /// systemd unit that would serve this version.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    pub pool_ready: bool,
    /// Command that installs this version (Servora never runs it).
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// False when the Remi repository on this Fedora release does not build the
    /// version at all, so `dnf` would answer "No match for argument".
    #[serde(default = "default_true")]
    pub installable: bool,
    /// Short, user-facing reason for `installable == false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
}

fn default_true() -> bool {
    true
}

/// Which parallel PHP builds the Remi repository offers on this machine.
///
/// Read from `dnf repoquery` once and reused: Remi stops building a branch on
/// newer Fedora releases (7.4, 8.0 and 8.1 are gone on Fedora 45), and a version
/// that is not built cannot be installed by naming its packages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemiAvailability {
    /// Version digits of the `phpNN-php-cli` packages that resolve, e.g. `82`.
    pub versions: Vec<String>,
    /// Fedora release the answer belongs to, for the message shown to the user.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fedora_release: Option<String>,
}

impl RemiAvailability {
    /// Does this release build `version` (`7.4`, `8.2`, …)?
    pub fn offers(&self, version: &str) -> bool {
        let digits = version.replace('.', "");
        self.versions.iter().any(|offered| offered == &digits)
    }

    /// `Fedora 45` or `this Fedora release`, for error messages.
    pub fn fedora_label(&self) -> String {
        let release: String = self
            .fedora_release
            .as_deref()
            .map(|raw| {
                raw.chars()
                    .filter(char::is_ascii_digit)
                    .take(2)
                    .collect::<String>()
            })
            .unwrap_or_default();
        if release.is_empty() {
            "this Fedora release".to_string()
        } else {
            format!("Fedora {release}")
        }
    }

    /// Versions Remi does offer, as `8.2, 8.3, 8.4`, for the hint.
    pub fn offered_versions(&self) -> String {
        let mut versions: Vec<String> = self
            .versions
            .iter()
            .filter_map(|digits| {
                (digits.len() == 2).then(|| format!("{}.{}", &digits[..1], &digits[1..]))
            })
            .collect();
        versions.sort();
        versions.join(", ")
    }
}

/// Ask dnf which parallel PHP builds the Remi repository provides.
///
/// One `repoquery` call, no shell, no privilege. `None` means the question could
/// not be answered (no dnf, no network, no Remi repository), and the caller then
/// keeps every version installable instead of guessing.
pub fn query_remi_versions(fedora_release: Option<&str>) -> Option<RemiAvailability> {
    let output = std::process::Command::new("dnf")
        .args([
            "-q",
            "--enablerepo=remi",
            "--enablerepo=remi-modular",
            "repoquery",
            "--available",
            "--queryformat",
            "%{name}\n",
            "php??-php-cli",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let versions = parse_remi_versions(&text);
    if versions.is_empty() {
        return None;
    }
    Some(RemiAvailability {
        versions,
        fedora_release: fedora_release.map(str::to_string),
    })
}

/// Package names like `php74-php-cli` → `74`, sorted and unique.
fn parse_remi_versions(text: &str) -> Vec<String> {
    let mut versions: Vec<String> = text
        .lines()
        .filter_map(|line| {
            let rest = line.trim().strip_prefix("php")?;
            let digits = rest.get(0..2)?;
            let suffix = &rest[2..];
            if suffix != "-php-cli" || !digits.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            Some(digits.to_string())
        })
        .collect();
    versions.sort();
    versions.dedup();
    versions
}

/// Packages the distribution repository provides for the system runtime.
pub const SYSTEM_PACKAGES: [&str; 2] = ["php", "php-fpm"];

/// Extensions a modern framework needs before a page stops answering 500.
///
/// Fedora and Remi ship them as separate packages, so a bare `php-fpm` install
/// has no `mbstring`, no `pdo_mysql` and no `intl` — exactly what Laravel and
/// WordPress call first.
pub const WEB_EXTENSIONS: [&str; 6] = ["mbstring", "xml", "pdo", "mysqlnd", "opcache", "intl"];

/// Extensions checked on every detected runtime.
pub const REQUIRED_EXTENSIONS: [&str; 4] = ["mbstring", "pdo_mysql", "dom", "intl"];

/// Packages that provide [`WEB_EXTENSIONS`] for one PHP build.
///
/// `php85-php-mbstring` for Remi, `php-mbstring` for the distribution.
pub fn extension_packages(digits: Option<&str>) -> Vec<String> {
    WEB_EXTENSIONS
        .iter()
        .map(|extension| match digits {
            Some(digits) => format!("php{digits}-php-{extension}"),
            None => format!("php-{extension}"),
        })
        .collect()
}

/// True when `package` may be handed to `dnf` by the privileged helper.
///
/// The list is deliberately tiny: the distribution PHP, the `phpNN-` parallel
/// packages and the Remi release RPM that provides them. Nothing else can be
/// installed through Servora.
pub fn is_allowed_package(package: &str) -> bool {
    let package = package.trim();
    if let Some(rest) = package.strip_prefix("https://rpms.remirepo.net/fedora/remi-release-") {
        let digits = rest.strip_suffix(".rpm").unwrap_or("");
        return (1..=2).contains(&digits.len())
            && digits.chars().all(|character| character.is_ascii_digit());
    }
    if matches!(package, "php" | "php-fpm" | "dnf-plugins-core") {
        return true;
    }
    // Distribution extensions: php-mbstring, php-xml, …
    if let Some(extension) = package.strip_prefix("php-") {
        return WEB_EXTENSIONS.contains(&extension);
    }
    // php82-php-fpm, php82-php-cli, …
    let Some(rest) = package.strip_prefix("php") else {
        return false;
    };
    let Some(digits) = rest.get(0..2) else {
        return false;
    };
    let suffix = &rest[2..];
    if !digits.chars().all(|character| character.is_ascii_digit()) {
        return false;
    }
    if matches!(suffix, "-php-fpm" | "-php-cli") {
        return true;
    }
    // php85-php-mbstring, php85-php-xml, …
    suffix
        .strip_prefix("-php-")
        .is_some_and(|extension| WEB_EXTENSIONS.contains(&extension))
}

/// Repository ids Servora may enable for an install transaction.
pub fn is_allowed_repo(repo: &str) -> bool {
    matches!(repo, "remi" | "remi-safe" | "remi-modular")
        || (repo
            .strip_prefix("remi-php")
            .map(|digits| {
                digits.len() == 2 && digits.chars().all(|character| character.is_ascii_digit())
            })
            .unwrap_or(false))
}

/// Repositories the parallel Remi packages live in.
///
/// `remi` carries the versioned `phpXX-*` packages on Fedora; `remi-modular`
/// holds the module streams. Both are enabled by the release RPM, and enabling
/// them again is harmless.
pub const REMI_REPOS: [&str; 2] = ["remi", "remi-modular"];

/// dnf transactions that install one catalogue entry.
///
/// A Remi version needs two: the first adds the Remi release RPM (and
/// `dnf-plugins-core`), the second installs the version's packages with the Remi
/// repositories explicitly enabled — `remi-modular` is disabled by default on
/// Fedora, which is why a single transaction used to fail.
pub fn install_transactions(
    entry: &PhpCatalogEntry,
    remi_configured: bool,
    fedora_release: Option<&str>,
) -> CoreResult<Vec<(Vec<String>, Vec<String>)>> {
    if entry.selector == "system" {
        let mut packages: Vec<String> = SYSTEM_PACKAGES
            .iter()
            .map(|name| name.to_string())
            .collect();
        packages.extend(extension_packages(None));
        return Ok(vec![(packages, Vec::new())]);
    }

    let version = entry.selector.strip_prefix("remi-").ok_or_else(|| {
        CoreError::InvalidInput(format!("`{}` is not installable", entry.selector))
    })?;
    let digits: String = version
        .chars()
        .filter(|character| character.is_ascii_digit())
        .collect();
    if digits.len() != 2 {
        return Err(CoreError::InvalidInput(format!(
            "`{}` is not a valid PHP version",
            entry.version
        )));
    }

    let mut transactions = Vec::new();
    if !remi_configured {
        let release = fedora_release
            .and_then(|raw| {
                let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
                digits.get(0..2).map(str::to_string)
            })
            .ok_or_else(|| {
                CoreError::Unsupported(
                    "the Fedora release could not be read, so the Remi repository cannot be added automatically; enable it by hand and retry"
                        .to_string(),
                )
            })?;
        transactions.push((
            vec![
                format!("https://rpms.remirepo.net/fedora/remi-release-{release}.rpm"),
                "dnf-plugins-core".to_string(),
            ],
            Vec::new(),
        ));
    }

    let mut packages = vec![
        format!("php{digits}-php-fpm"),
        format!("php{digits}-php-cli"),
    ];
    packages.extend(extension_packages(Some(&digits)));
    transactions.push((
        packages,
        REMI_REPOS.iter().map(|repo| repo.to_string()).collect(),
    ));

    for (packages, repos) in &transactions {
        for package in packages {
            if !is_allowed_package(package) {
                return Err(CoreError::Internal(format!(
                    "refusing to install `{package}`: it is not on the allowlist"
                )));
            }
        }
        for repo in repos {
            if !is_allowed_repo(repo) {
                return Err(CoreError::Internal(format!(
                    "refusing to enable `{repo}`: Servora does not manage that repository"
                )));
            }
        }
    }
    Ok(transactions)
}

/// Refuse a version this Fedora release cannot install, before dnf runs.
pub fn ensure_installable(entry: &PhpCatalogEntry) -> CoreResult<()> {
    if entry.installable {
        return Ok(());
    }
    let reason = entry
        .unavailable_reason
        .clone()
        .unwrap_or_else(|| format!("{} is not available for this Fedora release", entry.label));
    Err(CoreError::Unsupported(reason))
}

/// Packages that install one catalogue entry.
///
/// A Remi version also needs the Remi release RPM the first time, so the
/// repository is configured by the same transaction.
pub fn install_packages(
    entry: &PhpCatalogEntry,
    remi_configured: bool,
    fedora_release: Option<&str>,
) -> CoreResult<Vec<String>> {
    if entry.selector == "system" {
        let mut packages: Vec<String> = SYSTEM_PACKAGES
            .iter()
            .map(|name| name.to_string())
            .collect();
        packages.extend(extension_packages(None));
        return Ok(packages);
    }

    let version = entry.selector.strip_prefix("remi-").ok_or_else(|| {
        CoreError::InvalidInput(format!("`{}` is not installable", entry.selector))
    })?;
    let digits: String = version
        .chars()
        .filter(|character| character.is_ascii_digit())
        .collect();
    if digits.len() != 2 {
        return Err(CoreError::InvalidInput(format!(
            "`{}` is not a valid PHP version",
            entry.version
        )));
    }

    let transactions = install_transactions(entry, remi_configured, fedora_release)?;
    Ok(transactions
        .into_iter()
        .flat_map(|(packages, _)| packages)
        .collect())
}

/// Every PHP version Servora knows about, installed or not.
///
/// `availability` is what the Remi repository on this Fedora release actually
/// builds. A version it no longer builds is still listed (the machine may still
/// have it installed) but is marked as not installable, which is what stops the
/// "No match for argument: php74-php-fpm" failure before dnf ever runs.
pub fn catalog(
    inventory: &PhpInventory,
    availability: Option<&RemiAvailability>,
) -> Vec<PhpCatalogEntry> {
    let mut entries = Vec::new();

    let system = inventory
        .runtimes
        .iter()
        .find(|runtime| runtime.source == PhpSource::System);
    // The system entry is always listed; it only counts as installed when a
    // binary or its unit is really there.
    let system_installed = system
        .map(|runtime| runtime.binary.is_some() || runtime.unit_installed || runtime.pool_ready)
        .unwrap_or(false);

    entries.push(PhpCatalogEntry {
        version: "system".to_string(),
        selector: "system".to_string(),
        label: "Distribution PHP".to_string(),
        installed: system_installed,
        installed_version: system
            .filter(|runtime| system_installed)
            .map(|runtime| runtime.version.clone()),
        runtime_id: system.map(|runtime| runtime.id.clone()),
        unit: Some("php-fpm.service".to_string()),
        pool_ready: system.map(|runtime| runtime.pool_ready).unwrap_or(false),
        command: "sudo dnf install -y php php-fpm".to_string(),
        note: Some("The PHP version Fedora ships, served by `php-fpm.service`.".to_string()),
        installable: true,
        unavailable_reason: None,
    });

    for version in KNOWN_PHP_VERSIONS {
        let selector = format!("remi-{version}");
        let runtime = inventory.find(&selector).or_else(|| {
            inventory.runtimes.iter().find(|runtime| {
                runtime.source == PhpSource::Remi
                    && runtime.version.starts_with(&format!("{version}."))
            })
        });
        let digits = version.replace('.', "");
        // Only asked when the repository was readable; an unknown answer keeps
        // the version installable instead of blocking the user.
        let unavailable_reason = availability
            .filter(|available| !available.offers(version))
            .map(|available| {
                format!(
                    "Remi does not build PHP {} for {} — it only offers {}. The {} packages do not exist, so `dnf` answers “No match for argument”.",
                    version,
                    available.fedora_label(),
                    if available.offered_versions().is_empty() {
                        "no parallel builds".to_string()
                    } else {
                        available.offered_versions()
                    },
                    format!("php{digits}-php-*")
                )
            });

        entries.push(PhpCatalogEntry {
            version: version.to_string(),
            selector,
            label: format!("PHP {version}"),
            installed: runtime.is_some(),
            installed_version: runtime.map(|runtime| runtime.version.clone()),
            runtime_id: runtime.map(|runtime| runtime.id.clone()),
            unit: runtime
                .and_then(|runtime| runtime.unit.clone())
                .or_else(|| Some(format!("php{digits}-php-fpm.service"))),
            pool_ready: runtime.map(|runtime| runtime.pool_ready).unwrap_or(false),
            command: format!("sudo dnf install -y php{digits}-php-fpm php{digits}-php-cli"),
            note: Some(
                "Remi package: enable the Remi repository once, then each version ships its own php-fpm unit and pool."
                    .to_string(),
            ),
            installable: unavailable_reason.is_none(),
            unavailable_reason,
        });
    }

    entries
}

/// Everything discovered on the machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpInventory {
    pub runtimes: Vec<PhpRuntime>,
    pub phpenv: PhpenvInfo,
    /// Runtime used when neither a website nor the settings pick one.
    pub default_id: Option<String>,
    /// Detection notes worth showing in the UI.
    pub notes: Vec<String>,
}

impl PhpInventory {
    pub fn find(&self, id: &str) -> Option<&PhpRuntime> {
        let id = id.trim();
        self.runtimes
            .iter()
            .find(|runtime| runtime.id.eq_ignore_ascii_case(id))
    }

    /// The runtime Servora falls back to: a running system pool first, then any
    /// runtime whose pool is up.
    pub fn default_runtime(&self) -> Option<&PhpRuntime> {
        default_runtime(&self.runtimes)
    }

    /// Resolve the runtime a website should use.
    ///
    /// `website` is the per-site selection (`None` means "follow the global
    /// setting"), `global` is the settings value.
    pub fn resolve(&self, website: Option<&str>, global: Option<&str>) -> PhpResolution {
        let mut warning = None;
        let mut selected = None;

        for (value, origin) in [(website, "this website"), (global, "the global setting")] {
            let Some(raw) = value.map(str::trim).filter(|value| !value.is_empty()) else {
                continue;
            };
            match self.find(raw) {
                Some(runtime) => {
                    selected = Some(runtime.clone());
                    break;
                }
                None => {
                    warning.get_or_insert_with(|| {
                        format!("PHP `{raw}` from {origin} is not installed any more; using the default runtime")
                    });
                }
            }
        }

        let runtime = selected.or_else(|| self.default_runtime().cloned());
        let socket = runtime.as_ref().and_then(|runtime| {
            if runtime.can_serve() {
                runtime.fpm_socket.clone()
            } else {
                None
            }
        });

        if socket.is_none() {
            if let Some(runtime) = &runtime {
                warning.get_or_insert_with(|| {
                    format!(
                        "{} has no running php-fpm pool, so Apache keeps its default PHP handler",
                        runtime.label
                    )
                });
            }
        }

        PhpResolution {
            effective_id: runtime.as_ref().map(|runtime| runtime.id.clone()),
            version: runtime.as_ref().map(|runtime| runtime.version.clone()),
            runtime,
            socket,
            warning,
        }
    }
}

/// The outcome of resolving a website's PHP version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhpResolution {
    pub runtime: Option<PhpRuntime>,
    pub effective_id: Option<String>,
    /// Version written into the VirtualHost marker, when known.
    pub version: Option<String>,
    /// Socket Apache proxies to; `None` leaves the default handler untouched.
    pub socket: Option<String>,
    pub warning: Option<String>,
}

/// Filesystem roots used by detection. `root` is `/` in production and a
/// temporary directory in tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetectionPaths {
    pub root: PathBuf,
    pub phpenv_root: Option<PathBuf>,
    pub runtime_dir: Option<PathBuf>,
}

impl DetectionPaths {
    pub fn system() -> Self {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let phpenv_root = std::env::var_os("PHPENV_ROOT")
            .map(PathBuf::from)
            .or_else(|| home.map(|home| home.join(".phpenv")));
        Self {
            root: PathBuf::from("/"),
            phpenv_root: phpenv_root.filter(|path| path.exists()),
            runtime_dir: std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
        }
    }
}

fn at(root: &Path, path: &str) -> PathBuf {
    root.join(path.trim_start_matches('/'))
}

fn exists(path: &Path) -> bool {
    path.exists()
}

/// Parse `PHP 8.3.12 (cli) (built: …)` into `8.3.12`.
pub fn parse_php_version(text: &str) -> Option<String> {
    let first = text.lines().next()?.trim();
    let rest = first.strip_prefix("PHP")?.trim_start();
    let version: String = rest
        .chars()
        .take_while(|character| character.is_ascii_digit() || *character == '.')
        .collect();
    if version.is_empty() {
        None
    } else {
        Some(version)
    }
}

/// Settings shown on the PHP page, read with `ini_get` from the CLI.
///
/// Reading them needs no privilege: they are the values the CLI itself reports.
pub const INI_KEYS: [&str; 6] = [
    "memory_limit",
    "upload_max_filesize",
    "post_max_size",
    "max_execution_time",
    "max_input_vars",
    "display_errors",
];

/// One `key = value` line of a PHP configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpIniSetting {
    pub key: String,
    pub value: String,
}

/// What the PHP page shows for one installed runtime.
///
/// Every field is read from the binary itself (`php -m`, `php --ini`,
/// `php -r`), so an unreadable value stays `None` instead of being guessed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhpRuntimeDetails {
    /// Binary the values were read from.
    pub binary: String,
    pub extensions: Vec<String>,
    /// `Loaded Configuration File` from `php --ini`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ini_file: Option<String>,
    /// `Scan for additional .ini files in` from `php --ini`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ini_scan_dir: Option<String>,
    pub settings: Vec<PhpIniSetting>,
    /// Required extensions this build does not load.
    pub missing_extensions: Vec<String>,
}

/// Read modules, ini location and a few settings from one PHP binary.
pub fn runtime_details(binary: &Path) -> CoreResult<PhpRuntimeDetails> {
    if !exists(binary) {
        return Err(CoreError::NotFound(format!(
            "PHP binary {}",
            binary.display()
        )));
    }

    let modules = php_modules(binary).unwrap_or_default();
    let (ini_file, ini_scan_dir) = php_ini_paths(binary);
    let settings = INI_KEYS
        .iter()
        .filter_map(|key| {
            php_ini_value(binary, key).map(|value| PhpIniSetting {
                key: (*key).to_string(),
                value,
            })
        })
        .collect::<Vec<_>>();
    let missing_extensions = REQUIRED_EXTENSIONS
        .iter()
        .filter(|extension| !modules.iter().any(|module| module == *extension))
        .map(|extension| (*extension).to_string())
        .collect();

    Ok(PhpRuntimeDetails {
        binary: binary.display().to_string(),
        extensions: modules
            .into_iter()
            .map(|module| module.to_string())
            .collect(),
        ini_file,
        ini_scan_dir,
        settings,
        missing_extensions,
    })
}

/// `Loaded Configuration File` and the scan directory from `php --ini`.
fn php_ini_paths(binary: &Path) -> (Option<String>, Option<String>) {
    let Ok(output) = std::process::Command::new(binary).arg("--ini").output() else {
        return (None, None);
    };
    if !output.status.success() {
        return (None, None);
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut file = None;
    let mut scan = None;
    for line in text.lines() {
        if let Some((key, value)) = line.split_once(':') {
            let value = value.trim();
            if value.is_empty() {
                continue;
            }
            match key.trim() {
                "Loaded Configuration File" => file = Some(value.to_string()),
                "Scan for additional .ini files in" => scan = Some(value.to_string()),
                _ => {}
            }
        }
    }
    (file, scan)
}

/// One `ini_get` value, or `None` when the binary refuses to answer.
fn php_ini_value(binary: &Path, key: &str) -> Option<String> {
    // The key list is a constant, so this never interpolates user input.
    let script = format!("echo ini_get('{key}');");
    let output = std::process::Command::new(binary)
        .args(["-r", &script])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Some(if value.is_empty() {
        "(empty)".to_string()
    } else {
        value
    })
}

/// Extensions the build loads (`php -m`), `None` when the binary is unusable.
fn php_modules(binary: &Path) -> Option<Vec<String>> {
    if !exists(binary) {
        return None;
    }
    let output = std::process::Command::new(binary).arg("-m").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut modules = Vec::new();
    let mut in_modules = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_modules = line.eq_ignore_ascii_case("[PHP Modules]");
            continue;
        }
        if in_modules && !line.is_empty() {
            modules.push(line.to_ascii_lowercase());
        }
    }
    Some(modules)
}

/// Which of [`REQUIRED_EXTENSIONS`] are absent; empty when unknown.
fn missing_extensions(binary: Option<&Path>) -> Vec<String> {
    let Some(modules) = binary.and_then(php_modules) else {
        return Vec::new();
    };
    REQUIRED_EXTENSIONS
        .iter()
        .filter(|extension| !modules.iter().any(|module| module == *extension))
        .map(|extension| (*extension).to_string())
        .collect()
}

fn binary_version(binary: &Path) -> Option<String> {
    if !exists(binary) {
        return None;
    }
    let output = std::process::Command::new(binary).arg("-v").output().ok()?;
    parse_php_version(&String::from_utf8_lossy(&output.stdout))
}

/// `php82` → `8.2`.
fn version_from_dir_name(name: &str) -> Option<String> {
    let digits = name.strip_prefix("php")?;
    if digits.len() != 2 || !digits.chars().all(|character| character.is_ascii_digit()) {
        return None;
    }
    Some(format!("{}.{}", &digits[..1], &digits[1..]))
}

fn read_trimmed(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

// --------------------------------------------------------------- detection

/// Discover every PHP runtime on this machine.
pub fn detect(paths: &DetectionPaths) -> PhpInventory {
    let mut runtimes = Vec::new();
    runtimes.extend(detect_system(paths));
    runtimes.extend(detect_remi(paths));

    let (phpenv, phpenv_runtimes) = detect_phpenv(paths);
    runtimes.extend(phpenv_runtimes);

    // Removal is derived from what was detected, so the UI can list it exactly.
    for runtime in &mut runtimes {
        runtime.removal_packages = removal_packages(runtime);
    }

    let mut notes = Vec::new();
    runtimes.sort_by(|left, right| {
        let rank = |runtime: &PhpRuntime| match runtime.source {
            PhpSource::System => 0,
            PhpSource::Remi => 1,
            PhpSource::Phpenv => 2,
        };
        rank(left)
            .cmp(&rank(right))
            .then_with(|| left.version.cmp(&right.version))
    });
    runtimes.dedup_by(|left, right| left.id.eq_ignore_ascii_case(&right.id));

    if runtimes.iter().all(|runtime| !runtime.can_serve()) {
        notes.push(
            "No running php-fpm pool was found; start php-fpm (or the versioned unit) before Apache can serve PHP."
                .to_string(),
        );
    }
    if phpenv.available {
        notes.push(
            "phpenv switches the CLI PHP per directory. A phpenv build serves the web only when its own php-fpm pool socket exists."
                .to_string(),
        );
    }

    let default_id = default_runtime(&runtimes).map(|runtime| runtime.id.clone());

    PhpInventory {
        runtimes,
        phpenv,
        default_id,
        notes,
    }
}

fn default_runtime(runtimes: &[PhpRuntime]) -> Option<&PhpRuntime> {
    runtimes
        .iter()
        .find(|runtime| runtime.source == PhpSource::System && runtime.can_serve())
        .or_else(|| runtimes.iter().find(|runtime| runtime.can_serve()))
        .or_else(|| runtimes.first())
}

fn detect_system(paths: &DetectionPaths) -> Vec<PhpRuntime> {
    let socket = at(&paths.root, SYSTEM_SOCKET);
    let binary = at(&paths.root, "/usr/bin/php");
    let fpm = at(&paths.root, "/usr/sbin/php-fpm");
    // Read the module list from the CLI binary: it is the same build as php-fpm.
    let detected = binary_version(&binary);
    let version = detected
        .clone()
        .unwrap_or_else(|| "system default".to_string());
    vec![PhpRuntime {
        id: "system".to_string(),
        label: match &detected {
            Some(version) => format!("PHP {version} (system)"),
            None => "System PHP".to_string(),
        },
        version,
        source: PhpSource::System,
        binary: exists(&binary).then(|| binary.display().to_string()),
        fpm_binary: exists(&fpm).then(|| fpm.display().to_string()),
        pool_ready: exists(&socket),
        fpm_socket: Some(SYSTEM_SOCKET.to_string()),
        unit: Some("php-fpm.service".to_string()),
        unit_installed: unit_exists(&paths.root, "php-fpm.service"),
        removal_packages: Vec::new(),
        missing_extensions: missing_extensions(Some(&binary)),
    }]
}

fn remi_runtime(
    version: &str,
    socket: PathBuf,
    binary: PathBuf,
    fpm: PathBuf,
    unit: Option<String>,
    unit_installed: bool,
) -> PhpRuntime {
    let detected = binary_version(&binary);
    let version = detected.unwrap_or_else(|| version.to_string());
    PhpRuntime {
        id: format!("remi-{version}"),
        label: format!("PHP {version} (Remi)"),
        version,
        source: PhpSource::Remi,
        binary: exists(&binary).then(|| binary.display().to_string()),
        fpm_binary: exists(&fpm).then(|| fpm.display().to_string()),
        pool_ready: exists(&socket),
        fpm_socket: Some(socket.display().to_string()),
        removal_packages: Vec::new(),
        missing_extensions: missing_extensions(Some(&binary)),
        unit,
        unit_installed,
    }
}

/// Packages whose removal takes `runtime` away again.
///
/// Remi builds are self-contained (`php85-php-fpm`, `php85-php-cli` and the
/// extension packages), so removing those leaves the distribution PHP alone.
pub fn removal_packages(runtime: &PhpRuntime) -> Vec<String> {
    match runtime.source {
        PhpSource::System => {
            let mut packages: Vec<String> = SYSTEM_PACKAGES
                .iter()
                .map(|name| name.to_string())
                .collect();
            packages.extend(extension_packages(None));
            packages
        }
        PhpSource::Remi => {
            let digits: String = runtime
                .version
                .chars()
                .filter(char::is_ascii_digit)
                .take(2)
                .collect();
            if digits.len() != 2 {
                return Vec::new();
            }
            let mut packages = vec![
                format!("php{digits}-php-fpm"),
                format!("php{digits}-php-cli"),
            ];
            packages.extend(extension_packages(Some(&digits)));
            packages
        }
        // phpenv owns its builds; Servora never deletes from a home directory.
        PhpSource::Phpenv => Vec::new(),
    }
}

/// Extension packages that would complete `runtime` (empty for phpenv builds,
/// whose extensions are compiled in and cannot be installed by dnf).
pub fn extension_packages_for(runtime: &PhpRuntime) -> Vec<String> {
    match runtime.source {
        PhpSource::System => extension_packages(None),
        PhpSource::Remi => {
            let digits: String = runtime
                .version
                .chars()
                .filter(char::is_ascii_digit)
                .take(2)
                .collect();
            if digits.len() == 2 {
                extension_packages(Some(&digits))
            } else {
                Vec::new()
            }
        }
        PhpSource::Phpenv => Vec::new(),
    }
}

fn detect_remi(paths: &DetectionPaths) -> Vec<PhpRuntime> {
    let mut out = Vec::new();

    // Remi layout: /var/opt/remi/php82/run/php-fpm/www.sock
    if let Ok(entries) = std::fs::read_dir(at(&paths.root, "/var/opt/remi")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(version) = version_from_dir_name(&name) else {
                continue;
            };
            let unit = pool_unit_for(&name);
            out.push(remi_runtime(
                &version,
                at(
                    &paths.root,
                    &format!("/var/opt/remi/{name}/run/php-fpm/www.sock"),
                ),
                at(&paths.root, &format!("/usr/bin/{name}")),
                at(
                    &paths.root,
                    &format!("/opt/remi/{name}/root/usr/sbin/php-fpm"),
                ),
                unit.clone(),
                unit.as_deref()
                    .map(|unit| unit_exists(&paths.root, unit))
                    .unwrap_or(false),
            ));
        }
    }

    // Pool sockets for parallel packages: /run/php-fpm/php82-www.sock
    if let Ok(entries) = std::fs::read_dir(at(&paths.root, "/run/php-fpm")) {
        for entry in entries.flatten() {
            let file = entry.file_name().to_string_lossy().to_string();
            let Some(stem) = file.strip_suffix("-www.sock") else {
                continue;
            };
            let Some(version) = version_from_dir_name(stem) else {
                continue;
            };
            if out.iter().any(|runtime| runtime.version == version) {
                continue;
            }
            let socket = at(&paths.root, &format!("/run/php-fpm/{file}"));
            let unit = pool_unit_for(stem);
            out.push(remi_runtime(
                &version,
                socket,
                at(&paths.root, &format!("/usr/bin/{stem}")),
                at(&paths.root, &format!("/usr/sbin/{stem}-php-fpm")),
                unit.clone(),
                unit.as_deref()
                    .map(|unit| unit_exists(&paths.root, unit))
                    .unwrap_or(false),
            ));
        }
    }

    out
}

fn detect_phpenv(paths: &DetectionPaths) -> (PhpenvInfo, Vec<PhpRuntime>) {
    let Some(root) = paths.phpenv_root.clone() else {
        return (PhpenvInfo::default(), Vec::new());
    };
    if !root.is_dir() {
        return (PhpenvInfo::default(), Vec::new());
    }

    let mut runtimes = Vec::new();
    let mut names = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root.join("versions")) {
        for entry in entries.flatten() {
            if !entry.path().is_dir() {
                continue;
            }
            names.push(entry.file_name().to_string_lossy().to_string());
        }
    }
    names.sort();

    for name in &names {
        let dir = root.join("versions").join(name);
        let binary = dir.join("bin/php");
        let fpm = dir.join("sbin/php-fpm");
        let version = binary_version(&binary).unwrap_or_else(|| name.clone());

        // A phpenv build only serves the web when a pool of its own is up.
        let mut candidates = vec![
            dir.join("var/run/php-fpm.sock"),
            dir.join("run/php-fpm.sock"),
        ];
        if let Some(runtime_dir) = &paths.runtime_dir {
            candidates.push(runtime_dir.join(format!("php-fpm-{name}.sock")));
        }
        let socket = candidates
            .iter()
            .find(|candidate| exists(candidate))
            .cloned()
            .unwrap_or_else(|| dir.join("var/run/php-fpm.sock"));

        runtimes.push(PhpRuntime {
            id: format!("phpenv-{name}"),
            label: format!("PHP {version} (phpenv)"),
            version,
            source: PhpSource::Phpenv,
            binary: exists(&binary).then(|| binary.display().to_string()),
            fpm_binary: exists(&fpm).then(|| fpm.display().to_string()),
            pool_ready: exists(&socket),
            fpm_socket: Some(socket.display().to_string()),
            // phpenv is not a service manager: its pools are started by hand.
            unit: None,
            unit_installed: false,
            removal_packages: Vec::new(),
            // Extensions are compiled into the build, so dnf cannot add them.
            missing_extensions: Vec::new(),
        });
    }

    (
        PhpenvInfo {
            available: true,
            root: Some(root.display().to_string()),
            global_version: read_trimmed(&root.join("version")),
            versions: names,
            note: Some(
                "phpenv is installed. Its versions are listed for reference; only a version with a running php-fpm pool can serve websites."
                    .to_string(),
            ),
        },
        runtimes,
    )
}

/// Accept the selector stored in the settings and the website records.
pub fn validate_selector(raw: &str) -> CoreResult<Option<String>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > 32
        || !trimmed.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_')
        })
    {
        return Err(CoreError::InvalidInput(format!(
            "`{trimmed}` is not a valid PHP version selector"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("servora-php-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }

    #[test]
    fn versions_are_parsed_from_the_cli_banner() {
        assert_eq!(
            parse_php_version("PHP 8.3.12 (cli) (built: Oct 24 2025 10:00:00) (NTS)\n"),
            Some("8.3.12".to_string())
        );
        assert_eq!(parse_php_version("not php"), None);
        assert_eq!(parse_php_version("PHP (cli)"), None);
    }

    #[test]
    fn remi_prefixes_become_versions() {
        assert_eq!(version_from_dir_name("php82").as_deref(), Some("8.2"));
        assert_eq!(version_from_dir_name("php81").as_deref(), Some("8.1"));
        assert_eq!(version_from_dir_name("php8"), None);
        assert_eq!(version_from_dir_name("php82x"), None);
        assert_eq!(version_from_dir_name("php-fpm"), None);
    }

    #[test]
    fn the_system_runtime_is_always_listed_and_reports_its_pool() {
        let root = temp_root("system");
        let paths = DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        };

        let idle = detect(&paths);
        let system = idle.find("system").expect("system runtime");
        assert_eq!(system.source, PhpSource::System);
        assert!(!system.pool_ready);
        assert!(!system.can_serve());
        assert_eq!(system.fpm_socket.as_deref(), Some(SYSTEM_SOCKET));
        // With no pool running Servora still resolves the runtime, but no socket.
        let resolution = idle.resolve(None, None);
        assert_eq!(resolution.socket, None);
        assert!(resolution.warning.is_some());

        touch(&at(&root, SYSTEM_SOCKET));
        let running = detect(&paths);
        let resolution = running.resolve(None, None);
        assert_eq!(resolution.socket.as_deref(), Some(SYSTEM_SOCKET));
        assert_eq!(resolution.effective_id.as_deref(), Some("system"));
        assert!(resolution.warning.is_none());

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn remi_packages_are_discovered_from_both_layouts() {
        let root = temp_root("remi");
        touch(&at(&root, "/var/opt/remi/php82/run/php-fpm/www.sock"));
        touch(&at(&root, "/run/php-fpm/php83-www.sock"));
        // Not a PHP version, must be ignored.
        touch(&at(&root, "/var/opt/remi/php-fpm/run/php-fpm/www.sock"));

        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });

        let ids: Vec<&str> = inventory
            .runtimes
            .iter()
            .map(|runtime| runtime.id.as_str())
            .collect();
        assert!(ids.contains(&"remi-8.2"), "{ids:?}");
        assert!(ids.contains(&"remi-8.3"), "{ids:?}");
        assert!(inventory.find("remi-8.2").unwrap().pool_ready);
        assert!(inventory.find("remi-8.3").unwrap().pool_ready);

        let resolution = inventory.resolve(Some("remi-8.3"), None);
        assert_eq!(resolution.effective_id.as_deref(), Some("remi-8.3"));
        assert_eq!(
            resolution.socket.as_deref(),
            Some(
                at(&root, "/run/php-fpm/php83-www.sock")
                    .display()
                    .to_string()
                    .as_str()
            )
        );

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn phpenv_versions_are_listed_and_cannot_serve_without_a_pool() {
        let root = temp_root("phpenv");
        let phpenv = root.join("phpenv");
        fs::create_dir_all(phpenv.join("versions/8.2.27/sbin")).unwrap();
        fs::create_dir_all(phpenv.join("versions/8.3.14/sbin")).unwrap();
        fs::write(phpenv.join("version"), "8.3.14\n").unwrap();
        // One version has its own running pool.
        touch(&phpenv.join("versions/8.2.27/var/run/php-fpm.sock"));

        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: Some(phpenv.clone()),
            runtime_dir: None,
        });

        assert!(inventory.phpenv.available);
        assert_eq!(inventory.phpenv.global_version.as_deref(), Some("8.3.14"));
        assert_eq!(inventory.phpenv.versions, ["8.2.27", "8.3.14"]);

        let serving = inventory.find("phpenv-8.2.27").unwrap();
        assert_eq!(serving.source, PhpSource::Phpenv);
        assert!(serving.can_serve());

        let cli_only = inventory.find("phpenv-8.3.14").unwrap();
        assert!(!cli_only.pool_ready);
        assert!(!cli_only.can_serve());

        let resolution = inventory.resolve(Some("phpenv-8.3.14"), None);
        assert_eq!(resolution.socket, None);
        assert!(resolution.warning.unwrap().contains("php-fpm pool"));

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn an_explicit_version_wins_and_an_unknown_one_falls_back() {
        let root = temp_root("resolve");
        touch(&at(&root, "/var/opt/remi/php82/run/php-fpm/www.sock"));
        touch(&at(&root, SYSTEM_SOCKET));

        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });

        let explicit = inventory.resolve(Some("remi-8.2"), Some("system"));
        assert_eq!(explicit.effective_id.as_deref(), Some("remi-8.2"));

        let global = inventory.resolve(None, Some("remi-8.2"));
        assert_eq!(global.effective_id.as_deref(), Some("remi-8.2"));

        let missing = inventory.resolve(Some("remi-7.4"), None);
        assert_eq!(missing.effective_id.as_deref(), Some("system"));
        assert!(missing.warning.unwrap().contains("not installed"));

        let empty = inventory.resolve(Some("  "), Some(""));
        assert_eq!(empty.effective_id.as_deref(), Some("system"));

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn pools_know_their_systemd_unit() {
        let root = temp_root("units");
        touch(&at(&root, SYSTEM_SOCKET));
        touch(&at(&root, "/usr/lib/systemd/system/php-fpm.service"));
        touch(&at(&root, "/var/opt/remi/php82/run/php-fpm/www.sock"));
        touch(&at(&root, "/usr/lib/systemd/system/php82-php-fpm.service"));
        // A package directory without its unit file cannot be started.
        touch(&at(&root, "/var/opt/remi/php83/run/php-fpm/www.sock"));

        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });

        let system = inventory.find("system").unwrap();
        assert_eq!(system.unit.as_deref(), Some("php-fpm.service"));
        assert!(system.unit_installed);
        // Running already: nothing to start.
        assert!(!system.can_start());

        let remi82 = inventory.find("remi-8.2").unwrap();
        assert_eq!(remi82.unit.as_deref(), Some("php82-php-fpm.service"));
        assert!(remi82.unit_installed);

        let remi83 = inventory.find("remi-8.3").unwrap();
        assert_eq!(remi83.unit.as_deref(), Some("php83-php-fpm.service"));
        assert!(!remi83.unit_installed);
        assert!(!remi83.can_start());

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_stopped_pool_with_an_installed_unit_can_be_started() {
        let root = temp_root("startable");
        touch(&at(&root, "/var/opt/remi/php82/run/php-fpm/www.sock"));
        touch(&at(&root, "/usr/lib/systemd/system/php82-php-fpm.service"));
        // php83 is installed as a package but its pool is not running yet.
        touch(&at(&root, "/usr/lib/systemd/system/php83-php-fpm.service"));
        std::fs::create_dir_all(at(&root, "/var/opt/remi/php83")).unwrap();

        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });

        let running = inventory.find("remi-8.2").unwrap();
        assert!(running.pool_ready);
        assert!(!running.can_start(), "a running pool has nothing to start");

        let stopped = inventory.find("remi-8.3").unwrap();
        assert!(!stopped.pool_ready);
        assert!(stopped.unit_installed);
        assert!(stopped.can_start());
        assert_eq!(stopped.unit.as_deref(), Some("php83-php-fpm.service"));

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn only_php_fpm_units_are_accepted() {
        assert!(is_pool_unit("php-fpm.service"));
        assert!(is_pool_unit("php82-php-fpm.service"));
        assert!(is_pool_unit("php84-php-fpm.service"));
        for bad in [
            "httpd.service",
            "mariadb.service",
            "php82.service",
            "php-php-fpm.service",
            "php8x-php-fpm.service",
            "php8222-php-fpm.service",
            "php82-php-fpm.service; reboot",
            "/usr/lib/systemd/system/php82-php-fpm.service",
            "",
        ] {
            assert!(!is_pool_unit(bad), "{bad} must be rejected");
        }
    }

    #[test]
    fn the_catalogue_marks_versions_the_repository_does_not_build() {
        let root = temp_root("catalog-availability");
        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });
        // Fedora 45 reality: Remi only builds 8.2+.
        let availability = RemiAvailability {
            versions: vec![
                "82".into(),
                "83".into(),
                "84".into(),
                "85".into(),
                "86".into(),
            ],
            fedora_release: Some("Fedora release 45 (Forty Five)".into()),
        };

        let entries = catalog(&inventory, Some(&availability));
        let v74 = entries.iter().find(|entry| entry.version == "7.4").unwrap();
        assert!(!v74.installable);
        let reason = v74.unavailable_reason.as_deref().unwrap_or_default();
        assert!(reason.contains("PHP 7.4"), "{reason}");
        assert!(reason.contains("Fedora 45"), "{reason}");
        assert!(reason.contains("8.2, 8.3"), "{reason}");
        // The guard is what stops the install before dnf runs.
        assert!(ensure_installable(v74).is_err());

        let v82 = entries.iter().find(|entry| entry.version == "8.2").unwrap();
        assert!(v82.installable);
        assert!(v82.unavailable_reason.is_none());
        assert!(ensure_installable(v82).is_ok());

        // Without an answer from dnf nothing is blocked.
        let unchecked = catalog(&inventory, None);
        assert!(unchecked.iter().all(|entry| entry.installable));
    }

    #[test]
    fn remi_package_names_are_parsed() {
        let output = "php82-php-cli\nphp74-php-cli\nphp82-php-cli\nphp-php-cli\nphp8-php-cli\nphpX1-php-cli\n";
        assert_eq!(parse_remi_versions(output), vec!["74", "82"]);
        assert!(parse_remi_versions("").is_empty());
    }

    #[test]
    fn availability_answers_for_a_version() {
        let availability = RemiAvailability {
            versions: vec!["82".into(), "83".into()],
            fedora_release: Some("Fedora release 45 (Forty Five)".into()),
        };
        assert!(availability.offers("8.2"));
        assert!(availability.offers("8.3"));
        assert!(!availability.offers("7.4"));
        assert_eq!(availability.fedora_label(), "Fedora 45");
        assert_eq!(availability.offered_versions(), "8.2, 8.3");

        let unknown = RemiAvailability {
            versions: vec![],
            fedora_release: None,
        };
        assert_eq!(unknown.fedora_label(), "this Fedora release");
    }

    #[test]
    fn the_catalogue_marks_what_is_installed() {
        let root = temp_root("catalog");
        touch(&at(&root, "/usr/lib/systemd/system/php-fpm.service"));
        touch(&at(&root, "/var/opt/remi/php82/run/php-fpm/www.sock"));
        touch(&at(&root, "/usr/lib/systemd/system/php82-php-fpm.service"));

        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });
        let entries = catalog(&inventory, None);

        // Every known version is listed, whether installed or not.
        assert_eq!(entries.len(), KNOWN_PHP_VERSIONS.len() + 1);
        let system = &entries[0];
        assert_eq!(system.selector, "system");
        assert!(system.installed, "the unit file is there");

        let v82 = entries.iter().find(|entry| entry.version == "8.2").unwrap();
        assert!(v82.installed);
        assert_eq!(v82.runtime_id.as_deref(), Some("remi-8.2"));
        assert_eq!(v82.unit.as_deref(), Some("php82-php-fpm.service"));
        assert_eq!(v82.installed_version.as_deref(), Some("8.2"));
        assert!(v82.pool_ready);

        let v84 = entries.iter().find(|entry| entry.version == "8.4").unwrap();
        assert!(!v84.installed);
        assert_eq!(v84.runtime_id, None);
        assert_eq!(v84.unit.as_deref(), Some("php84-php-fpm.service"));
        assert_eq!(
            v84.command,
            "sudo dnf install -y php84-php-fpm php84-php-cli"
        );

        // Two-digit versions keep their directory name in the command.
        let v80 = entries.iter().find(|entry| entry.version == "8.0").unwrap();
        assert_eq!(
            v80.command,
            "sudo dnf install -y php80-php-fpm php80-php-cli"
        );
        let v74 = entries.iter().find(|entry| entry.version == "7.4").unwrap();
        assert_eq!(v74.unit.as_deref(), Some("php74-php-fpm.service"));

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn an_empty_machine_lists_every_version_as_missing() {
        let root = temp_root("catalog-empty");
        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });
        let entries = catalog(&inventory, None);
        assert_eq!(entries.len(), KNOWN_PHP_VERSIONS.len() + 1);
        assert!(entries
            .iter()
            .all(|entry| !entry.installed || entry.version == "system"));
        assert!(!entries[0].installed, "no unit file means not installed");
        assert!(entries
            .iter()
            .any(|entry| entry.command.contains("dnf install")));
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn only_php_packages_are_installable() {
        for good in [
            "php",
            "php-fpm",
            "dnf-plugins-core",
            "php74-php-fpm",
            "php82-php-cli",
            "php85-php-mbstring",
            "php82-php-xml",
            "php85-php-mysqlnd",
            "php-mbstring",
            "php-intl",
            "https://rpms.remirepo.net/fedora/remi-release-45.rpm",
        ] {
            assert!(is_allowed_package(good), "{good} should be allowed");
        }
        for bad in [
            "httpd",
            "mariadb-server",
            "php82-php-common",
            "php8-php-fpm",
            "php822-php-fpm",
            "php82-fpm",
            "php85-php-pecl-redis6",
            "php85-php-mbstring; reboot",
            "php-mbstring php-fpm",
            "php82-php-cli; reboot",
            "https://example.com/evil.rpm",
            "https://rpms.remirepo.net/fedora/remi-release-x.rpm",
            "",
        ] {
            assert!(!is_allowed_package(bad), "{bad} must be refused");
        }
    }

    #[test]
    fn only_remi_repositories_can_be_enabled() {
        for good in ["remi", "remi-safe", "remi-modular", "remi-php82"] {
            assert!(is_allowed_repo(good), "{good} should be allowed");
        }
        for bad in ["fedora", "updates", "rpmfusion-free", "remi-php8", ""] {
            assert!(!is_allowed_repo(bad), "{bad} must be refused");
        }
    }

    #[test]
    fn install_commands_cover_the_catalogue() {
        let root = temp_root("install-args");
        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });
        let entries = catalog(&inventory, None);

        let system = entries.iter().find(|e| e.selector == "system").unwrap();
        let system_packages = install_packages(system, true, Some("Fedora release 45")).unwrap();
        assert_eq!(&system_packages[..2], ["php", "php-fpm"]);
        // The extensions a framework needs come along; without them the first
        // request after a fresh install dies with "undefined function mb_split".
        assert!(system_packages.contains(&"php-mbstring".to_string()));

        let v82 = entries.iter().find(|e| e.version == "8.2").unwrap();
        // With Remi already configured only the version's packages are needed.
        let remi_packages = install_packages(v82, true, None).unwrap();
        assert_eq!(&remi_packages[..2], ["php82-php-fpm", "php82-php-cli"]);
        assert!(remi_packages.contains(&"php82-php-mbstring".to_string()));
        assert!(remi_packages.contains(&"php82-php-mysqlnd".to_string()));
        // Without it the release RPM and dnf-plugins-core come first.
        let with_repo =
            install_packages(v82, false, Some("Fedora release 45 (Forty Five)")).unwrap();
        assert_eq!(
            with_repo[0],
            "https://rpms.remirepo.net/fedora/remi-release-45.rpm"
        );
        assert_eq!(with_repo[1], "dnf-plugins-core");
        assert_eq!(&with_repo[2..4], ["php82-php-fpm", "php82-php-cli"]);

        // An unknown Fedora release cannot be turned into a URL.
        assert!(install_packages(v82, false, None).is_err());

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn install_hints_are_safe_to_copy() {
        let hints = install_hints();
        assert_eq!(hints.len(), 3);
        assert!(hints[0].command.starts_with("sudo dnf install"));
        assert!(hints.iter().any(|hint| hint.command.contains("php-fpm")));
        assert!(hints.iter().any(|hint| hint.command.starts_with("phpenv")));
        // No shell chaining that would run something unexpected after `&&`… except
        // the deliberate phpenv recipe, which is two phpenv calls.
        for hint in &hints {
            assert!(
                !hint.command.contains(';'),
                "{} must stay one command",
                hint.command
            );
            assert!(!hint.command.contains('|'));
            assert!(!hint.command.contains('`'));
        }
    }

    #[test]
    fn selectors_are_validated() {
        assert_eq!(
            validate_selector("  system  ").unwrap().as_deref(),
            Some("system")
        );
        assert_eq!(
            validate_selector("remi-8.2").unwrap().as_deref(),
            Some("remi-8.2")
        );
        assert_eq!(validate_selector("").unwrap(), None);
        assert!(validate_selector("8.2; rm -rf /").is_err());
        assert!(validate_selector("a/b").is_err());
        assert!(validate_selector(&"x".repeat(33)).is_err());
    }

    #[test]
    fn the_phpenv_pool_recipe_matches_what_detection_expects() {
        let recipe = phpenv_pool_recipe(
            Path::new("/home/ana/.phpenv/versions/8.5.11/sbin/php-fpm"),
            "8.5.11",
        );

        assert_eq!(recipe.unit, "servora-php8511-fpm.service");
        assert_eq!(
            recipe.socket,
            "/home/ana/.phpenv/versions/8.5.11/var/run/php-fpm.sock"
        );
        assert_eq!(recipe.steps.len(), 4);

        let all = recipe
            .steps
            .iter()
            .map(|step| step.command.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        // The socket the code watches must be the one the recipe creates.
        assert!(all.contains("listen = /home/ana/.phpenv/versions/8.5.11/var/run/php-fpm.sock"));
        // Apache may only use a socket outside /run with this label.
        assert!(all.contains("httpd_var_run_t"));
        // The service runs the labelled copy, never the home directory tree.
        assert!(all.contains("ExecStart=/opt/servora/php/8.5.11/sbin/php-fpm"));
        assert!(all.contains("systemctl enable --now servora-php8511-fpm.service"));
        assert!(!all.contains("~"));
    }

    #[test]
    fn every_version_gets_its_own_unit_name() {
        assert_eq!(compact_version("8.4.26"), "8426");
        assert_eq!(compact_version("8.5.0"), "850");
        assert_ne!(
            phpenv_pool_recipe(Path::new("/p/8.4.26/sbin/php-fpm"), "8.4.26").unit,
            phpenv_pool_recipe(Path::new("/p/8.5.0/sbin/php-fpm"), "8.5.0").unit
        );
    }

    #[test]
    fn removal_only_touches_what_servora_installed() {
        let root = temp_root("removal-packages");
        let inventory = detect(&DetectionPaths {
            root: root.clone(),
            phpenv_root: None,
            runtime_dir: None,
        });

        // A Remi runtime removes its own parallel packages, never the distro PHP.
        let remi = PhpRuntime {
            id: "remi-8.5.13".into(),
            version: "8.5.13".into(),
            source: PhpSource::Remi,
            label: "PHP 8.5.13 (Remi)".into(),
            binary: None,
            fpm_binary: None,
            fpm_socket: None,
            pool_ready: false,
            unit: Some("php85-php-fpm.service".into()),
            unit_installed: true,
            removal_packages: Vec::new(),
            missing_extensions: Vec::new(),
        };
        let packages = removal_packages(&remi);
        assert_eq!(&packages[..2], ["php85-php-fpm", "php85-php-cli"]);
        assert!(packages.contains(&"php85-php-mbstring".to_string()));
        assert!(!packages.iter().any(|package| package == "php"));
        assert!(packages.iter().all(|package| is_allowed_package(package)));

        // phpenv builds are never deleted by dnf.
        let phpenv = inventory
            .runtimes
            .iter()
            .find(|runtime| runtime.source == PhpSource::Phpenv)
            .cloned();
        if let Some(phpenv) = phpenv {
            assert!(removal_packages(&phpenv).is_empty());
        }

        // The system entry lists the distribution packages and its extensions.
        let system = inventory
            .runtimes
            .iter()
            .find(|runtime| runtime.source == PhpSource::System)
            .expect("system runtime");
        let system_packages = removal_packages(system);
        assert_eq!(&system_packages[..2], ["php", "php-fpm"]);
        assert!(system_packages.contains(&"php-mbstring".to_string()));

        fs::remove_dir_all(root).ok();
    }
}
