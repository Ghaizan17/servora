# Changelog

All notable changes to Servora are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-12-01

### Fixed

- Installing a PHP version Remi no longer builds on this Fedora release (7.4,
  8.0 and 8.1 on Fedora 45) failed with dnf's raw
  `No match for argument: php74-php-fpm`. Servora asks the repository itself
  (`dnf repoquery --available php??-php-cli`, one call, cached for five minutes)
  which parallel builds exist, marks the rest `installable: false` with the
  reason, disables their Install button and explains it in the row, and refuses
  the install before any plan or Polkit prompt is built.
- `install_php` no longer reaches dnf when the version is unavailable, so the
  error is a plain sentence instead of a package-name list.

## [0.2.0] - 2026-12-01

### Added

- PHP versions, globally or per website. `servora-core` gained `php.rs`, which
  discovers the distribution `php-fpm` package, parallel Remi builds
  (`php80`…`php84`) and [phpenv](https://github.com/phpenv/phpenv) versions, and
  resolves the FastCGI socket Apache should proxy to. The global default lives in
  `config.json` (`phpVersion`), each website may pin its own version in
  `websites.json`, and the VirtualHost records it as `# php: <selector>` next to
  the matched `SetHandler proxy:unix:<socket>`.
- **PHP page** (sidebar → *PHP*): the runtimes card lists every discovery result
  with source, socket, pool state and CLI path plus *Use globally*; the websites
  card shows each project's pinned version, the PHP its VirtualHost really serves
  (parsed back from `conf.d`) and a dropdown to pin or unpin it, with *Apply
  global to the rest* for the sites that follow the global version.
- `set_website_php_version` command, so a version can be changed from that page
  without replaying the whole website form.
- Servora can now install PHP itself. A new `InstallPackages` plan step lets the
  privileged helper run `dnf install -y` for an allowlisted set of packages
  (`php`, `php-fpm`, `dnf-plugins-core`, `phpNN-php-fpm`, `phpNN-php-cli`, and the
  Remi release RPM when that repository is not configured). The package list is
  built in `servora-core`, validated again by the helper, and Pkexec/Polkit asks
  before anything runs; the copyable-command dialog stays as the manual fallback.
  The helper timeout for an authenticated run was raised to 15 minutes so a dnf
  transaction fits.
- New: **Remove** on an installed PHP version. Servora stops the pool, runs
  `dnf remove -y` on that version's own packages (a Remi version never touches
  the distribution PHP), and refuses while a website or the global setting still
  points at it — the dialog lists those sites instead. phpenv builds are left to
  `phpenv uninstall`. Removing packages is a new plan step (`removePackages`)
  that the helper validates against the same allowlist as installs.
- The helper advertises `plan-api 3` now that its package allowlist includes the
  PHP extension packages; Servora's PHP page shows the **Update helper** banner
  for the older `plan-api 2` binary, whose allowlist refuses
  `php85-php-mbstring`.
- Fixed: a site served by a freshly installed Remi PHP answered **HTTP 500**
  with `Call to undefined function mb_split()`. `phpNN-php-fpm` ships no
  extensions, so an install now also brings `phpNN-php-mbstring`, `-xml`,
  `-pdo`, `-mysqlnd`, `-opcache` and `-intl` (and the matching `php-*` packages
  for the distribution PHP). Detection reads `php -m` for every runtime, the
  PHP page marks one with `missing mbstring, pdo_mysql, …` and offers **Install
  extensions**, which installs them and restarts the pool.
- phpenv builds are labelled **CLI only** on the PHP page and get a **Pool
  recipe** button: a dialog with the exact, tested commands that copy the build
  to `/opt/servora/php`, write a pool config, label the socket
  `httpd_var_run_t` and install `servora-phpNNNN-fpm.service`. The recipe puts
  the socket at the path detection watches, so after running it the runtime
  turns pool-ready and can be pinned per website.
- Installing a PHP version shows a real progress bar on the PHP page (and under
  the Install button in Diagnostics): the helper streams one event per plan step
  on stderr, Rust forwards it as `servora://plan-progress`, and the bar shows the
  current `dnf` command, `step n/total`, elapsed time, and green when done.
- The GUI now checks the installed helper's plan format (`servora-helper
  --version` reports `plan-api`) and shows a warning banner with an **Update
  helper** button on the PHP page when the helper predates the install step. The
  button copies the helper that ships with this build over
  `/usr/libexec/servora-helper` through pkexec/Polkit.
- Fixed: installing a Remi PHP version always failed with "dnf reported an
  error". Two causes: the CLI package was named `phpNN-cli` (the package is
  `phpNN-php-cli`, as `php82-php-cli`), and the release RPM and the version
  packages were resolved in one transaction, before the Remi repository existed.
  Servora now installs the release RPM first and the version second, enables
  `remi`/`remi-modular` explicitly, and the UI shows dnf's real output plus the
  helper's refusal reason (previously a rejected plan had no message at all).
- The PHP page lists **every** known version, installed or not: the version card
  is a catalogue (distribution package + Remi 7.4 … 8.5 + any detected phpenv
  build) where missing versions carry an **Install** button that installs the
  version, plus a copy button for the same command.
- The PHP page never leaves an empty screen: with no runtime installed it shows
  an **Install PHP** button (header + empty state) that opens three copyable
  recipes — `sudo dnf install -y php php-fpm`, Remi parallel packages and phpenv
  — plus a *Reload* action. The same dialog is one click away from Diagnostics:
  the failing *PHP* and *PHP-FPM running* checks get an **Install PHP** button,
  and the PHP package lines of the environment matrix get a copy button. Servora
  still never runs `sudo` or installs packages. A pinned version that is no longer installed now shows as
  `8.2 · not installed` instead of blanking its dropdown.
- The PHP page paginates its website list at ten per page (Previous / Next footer
  with a `Showing 11–20 of 24 · page 2 of 3` line) and scrolls as one page: the
  Websites card no longer nests a scroll area of its own.
- Settings → *PHP runtime*: version picker, the socket in effect, detection
  notes and an *Apply to websites that follow it* button that rewrites the
  VirtualHosts of the sites without a pinned version.
- *PHP version* field in the create / edit website dialog, a `PHP x.y` badge in
  the list and a `PHP` row in the details panel (`8.2 (live)` when the file on
  disk agrees).
- `get_php_runtimes` and `apply_global_php_version` IPC commands; recovery now
  restores the pinned version from the `# php:` marker.
- A version is only written to a VirtualHost when its pool socket exists, so a
  site can never silently point at a PHP that is not running; the operation
  report explains when a pool is missing.
- Closing the window now asks before anything happens. A dialog offers *Quit
  Servora* (exit the program), *Minimize to tray* (keep it running) and *Cancel*,
  states how many services are running and reminds that quitting never stops a
  service. The tray **Quit** entry asks the same question, and the dialog offers
  *Ask before closing Servora* so the prompt can be turned off without opening
  Settings.
- `confirmOnClose` setting (default `true`) and an **Ask before closing** switch
  under *Settings → Window & notifications*. Existing config files without the
  key keep asking.
- `close.rs` owns the flow: `CloseRequested` is intercepted, the window is raised
  and `servora://close-requested` is emitted; the frontend answers with the new
  `quit_app` / `hide_to_tray` commands. If the event cannot be delivered the old
  behaviour (minimize, or exit) is used so the window can never get stuck open.
- The preview harness now dispatches mocked events and the navigation smoke test
  checks the close prompt (all three buttons, the checkbox, and that Cancel
  dismisses it).
- Website Manager: create, edit, rename, remove and inspect local Apache sites
  with search, filter, sort and a details panel.
- Standalone Rust core (`crates/servora-core`) owning domain validation, hosts
  rendering, VirtualHost rendering/parsing, project detection, ACL and SELinux
  planning, transactional execution with rollback, diagnostics and migration.
- Privileged helper (`crates/servora-helper`) invoked through `pkexec`, with a
  Polkit action (`dev.servora.app.manage-sites`) and strict path restrictions.
- siteForge migration: scan, preview, selective import, migration log, backups,
  idempotent re-import and no runtime dependency on siteForge.
- Domain Manager page and Diagnostics page (health checks + environment matrix
  with `dnf install` guidance).
- Transactional website changes: `apachectl configtest` before every reload and
  snapshot-based rollback of the files a failing plan already wrote.
- Native directory picker, focus-trapping modal dialogs, and About page.
- **Interface pass** across every page: refined tokens (secondary text is lighter,
  borders crisper), one `.section-title` / `.icon-tile` / `.data-table` / `.stat`
  vocabulary instead of inline duplicates, denser cards and tables, skeleton
  loaders, and a documented design system in
  [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md).
- `get_system_resources` still reports the filesystem Servora writes to (its data
  directory) as `diskPath`/`diskMount`, resolved from `/proc/self/mountinfo` with
  the nearest existing parent before that directory exists; the Dashboard keeps
  three tiles (CPU load, Servora memory, Servora uptime) and no longer shows a
  storage tile.
- **Dashboard** progress fixed: the resource meters were rendered as inline
  `<span>`s, so the fill stayed 0×0 and no bar was ever visible — `.meter` and
  `.meter-fill` are now blocks. A *Start All / Stop All / Restart All* run also has
  a real progress bar again (`.progress-track`), driven by the
  `servora://batch-progress` events with `aria-valuenow`/`aria-valuemax`.
- **Dashboard** now shows real host readings from `/proc` (`get_system_resources`:
  load average per core, memory and swap, disk usage of `/`, uptime, kernel and
  Fedora release), website counts with the sites that need attention, recent
  activity from the operation history, and palette commands for Start/Restart/Stop
  All.
- **Websites**: a **Folder** badge and a details-dialog **Open folder** action run
  `open_site_folder`, which passes only a stored project path to `xdg-open` as
  your user; **Copy path** copies the project root.
- **Domains**: search box, Managed / Other tools filter, an owner column that also
  lists hosts entries Servora does not own, and **Copy** / **Open** badges per row.
  `get_managed_domains` returns unmanaged lines too (read-only).
- **PHP**: a **Details** badge per runtime opens modules, the loaded php.ini, the
  scan directory and the values of six settings, all read from the binary with the
  new `get_php_runtime_details` command (`php -m`, `php --ini`, `php -r`).
- **Logs**: text filter with `<mark>` highlighting, a **Live** toggle that pauses
  polling, and a `.log` download; the view only follows the tail when it is
  already at the bottom.
- **Diagnostics**: checks are grouped by area (Apache, PHP, Database, Security,
  Privileges, Hosts file, System) with per-group failure counts, a copy button on
  every remediation command and a one-line "what to do next" hint on failures.
- **Settings**: a search box filters the cards by their rendered text.
- **About**: build table (version, identifier, license, config/log paths, units),
  repository / changelog / security links and copy buttons for every path.
- **Command palette** (`Ctrl/Cmd+K`) with page-aware actions, `Ctrl+1`…`Ctrl+8`
  page shortcuts and `F5` to re-read the current page.
- **Native fullscreen** with `F11`, `Escape` to leave, a header button and a
  palette entry. All paths call the window API (`set_fullscreen`,
  `toggle_fullscreen`, `get_fullscreen`); the window reports its state through
  `servora://fullscreen` (also emitted on resize, so a transition started by the
  window manager stays in sync). F11 is handled by one listener in the shell, so
  it cannot toggle twice. No native menubar is installed, so the window keeps no
  menu strip.
- Settings → *Appearance* has a **Text size** control (Small / Default / Large /
  Larger). It zooms the whole webview, so text, padding and icons scale together
  and long labels never clip. The value is stored as `fontScalePercent` in
  `config.json` (85–150, clamped and validated in Rust), re-applied before the
  window is shown on every start, and pushed through the new `apply_font_scale`
  command whenever it changes.
- The **Domains** page has an **Edit** badge on every managed row: it opens
  the same domain dialog the Websites page uses (*Rename domain*), so a domain
  can be changed from the place it is listed.
- That dialog offers **Update APP_URL in .env**. When the project's `.env`
  holds an `APP_URL` key, Servora can point it at the new domain in the same
  action. Only that key's value is rewritten — comments, order, quoting,
  spacing and CRLF endings are preserved, and the file is rewritten in place
  so ownership, mode and SELinux label survive. Projects without a `.env`, or
  without `APP_URL`, are left alone and the dialog says so before saving.
  `get_website_env` is the read-only command behind that check, and
  `rename_website` takes an optional `updateEnv` flag; a failed `.env` write is
  reported as a warning and never undoes the rename. `servora-core` gained
  `envfile`, the pure `APP_URL` reader/rewriter with unit tests.
- Row and card actions across the app are pill **badges** instead of generic
  buttons: details is blue (`--color-info`), edit is amber, remove/delete is red,
  install/start are green, and the rest stay neutral (`.badge-action`,
  `.badge-info`, `.badge-warn`, `.badge-danger`, `.badge-ok` in `app.css`).
  Page-level actions (toolbars, pagers, dialog footers) keep the normal button
  treatment so the hierarchy stays readable.
- Every action badge carries an icon **and** a label — the icon-only row actions on
  the Websites page became *Details / Edit / Remove*, *Use globally* gained an
  icon, and the environment matrix now offers a labelled *Copy* badge beside every
  `sudo dnf install …` line instead of only the PHP ones.
- Fixed: `.btn-primary` kept its dark label in the light theme, where the accent
  is a darker teal, so the label now follows a `--color-on-accent` token — dark in
  the default dark palette, white in light mode. The switch knob that sits on the
  accent track uses the same token.

### Fixed

- Importing or re-saving a domain in `/etc/hosts` now removes the leftover
  duplicate lines for that domain (the siteForge rename bug), while lines for
  other domains are preserved.
- Removing a website deletes the SELinux file-context rules Servora added
  instead of leaving stale patterns behind.
- Privileged backups are written to `/var/lib/servora/backups` instead of the
  helper's `$HOME`, which after `pkexec` is `/root`.

### Documentation

- README documents the whole uninstall path: package removal, the manual-install
  leftovers (`~/.local/bin`, launcher, icons, caches), the data directories,
  `/var/lib/servora` backups, and the Apache configuration that is left in place
  on purpose so sites keep serving.
- README documents the AppImage privileged-pieces step and the workspace layer of
  the project layout.

### Changed

- Navigation is grouped into *Workspace* (Dashboard, Websites, Domains, Logs) and
  *System* (Diagnostics, Settings, About); the sidebar subtitle is now
  "Environment".
- Errors carry the core's stable codes and remediation hints end to end.

### Security

- The only privileged component is a non-setuid helper that replays typed steps,
  refuses paths outside `/etc/httpd/conf.d` and `/etc/hosts`, and ignores
  `SERVORA_TEST_ROOT`.
- SELinux is never disabled; Servora only adds file contexts and runs
  `restorecon` on the paths it manages.

## [0.1.4] - 2026-11-25

### Fixed

- The Websites page could be empty while the Domain manager still listed the
  domains. `websites.json` had been removed (profile reset, restored home,
  `rm -rf ~/.local/share/servora`) while the VirtualHosts and hosts lines stayed,
  and the website list only read that file. The list now reconciles with the live
  configuration: every `# Managed by Servora` VirtualHost without a stored record
  is adopted back, marked `recovered`, and written into the metadata again with a
  `recover` entry in the history.
- Reading the domain manager performs the same reconciliation, so both pages
  always agree. A managed hosts line whose website no longer exists is reported as
  a domain pointing at an unknown website instead of being listed silently.

### Added

- `servora-core::recover` rebuilds `Website` records from the marker header and
  the parsed VirtualHost (name, project path, document root, type), ignoring
  configurations owned by other tools.
- `WebsiteStore::upsert` and `WebsiteOrigin::Recovered`; the details panel and the
  list badge say "recovered" with an explanatory tooltip.

## [0.1.3] - 2026-11-25

### Changed

- Native `<select>` elements are gone. The log line limit and the project type
  field now use `components/select.js`, a listbox built from the design tokens:
  same border, radius, hover and focus ring as `.field`, teal highlight for the
  selected row, and a check mark. It follows the dark and light themes because it
  reads the same CSS variables.
- The dropdown supports keyboard navigation (ArrowUp / ArrowDown / Home / End /
  Enter / Space / Escape / Tab), reports `aria-haspopup` / `aria-expanded` /
  `aria-activedescendant`, closes on an outside click, and flips above the trigger
  when the list would leave its dialog or the viewport.

### Added

- The navigation smoke test now covers the dropdowns as well: no native `<select>`
  may render, the list must open, respond to the keyboard, select a value, close,
  mark exactly one option as selected, stay inside its dialog and inside the
  viewport.

## [0.1.2] - 2026-11-25

### Fixed

- Leaving the **Domains** (or **About**, or **Diagnostics**) page closed the
  window content and stopped navigation: the router called `unmount()` on pages
  that do not define one, threw a `TypeError` after clearing the view, and never
  mounted the next page. The call is now optional and a page that throws is shown
  as an error state instead of an empty window.
- Content now keeps a consistent gap from the sidebar and the window edge: the
  padding lives in the shell view host instead of being repeated by some pages and
  missing from others (Websites, Domains, Diagnostics and About had none).

### Added

- `scripts/ui-smoke.sh` — headless navigation smoke test over the preview harness
  (`?smoke=1`) that clicks every page in both directions and fails on an empty
  view, raw markup, a stale header, a stale hash, missing content padding or
  horizontal overflow.

## [0.1.1] - 2026-11-25

### Fixed

- Empty and error states rendered as raw HTML. `placeholder()` returned a markup
  string that the Websites, Domains, Diagnostics, Logs, Dashboard and migration
  dialog call sites appended as a text node, so the pages showed `<div class="…">`
  and `[object Object]` instead of the message. The helper now builds a real
  element and its action is a real button with a click handler.
- Placeholders styled with `tone: "danger"` used the muted colour instead of the
  error colour.

## [0.1.0] — 2026-11-25

First working release.

### Added

- Tauri 2 desktop application `dev.servora.app` with a dark-first interface.
- systemd integration over D-Bus for `httpd.service`, `php-fpm.service` and
  `mariadb.service` with a Rust-enforced unit allowlist.
- Typed service states: active, inactive, activating, deactivating, failed,
  unknown.
- Per-service start, stop and restart, with post-operation state verification.
- Batch operations: Start All (mariadb → php-fpm → httpd), Stop All (reverse),
  Restart All, each reporting per-service results and streaming progress to the
  UI.
- Dashboard with service cards, overall status, automatic refresh (default
  3 s, no overlapping requests) and a last-update timestamp.
- Logs page backed by `journalctl` with all/warning/error filters, configurable
  line limit, auto/manual refresh, clipboard copy, empty and error states.
- System tray with live service states, Start All, Stop All, Open Dashboard and
  Quit; optional minimize-to-tray on window close.
- Settings page with theme, refresh interval, tray and notification toggles, log
  line limit and application/security information.
- Atomic JSON configuration in `~/.config/servora/config.json` with validation
  and repair of out-of-range values.
- Structured error payloads (`code`, `message`, `hint`) for permission denied,
  cancelled authorization, timeouts, missing units, D-Bus and systemd failures.
- RPM and AppImage packaging, desktop entry and application icon.
- 51 Rust unit tests plus 9 live systemd integration tests, including
  start/stop/restart roundtrips authorized through Polkit.
- Service actions request interactive authorization (`AllowInteractiveAuth`),
  so Polkit can prompt instead of rejecting the call.

### Known limitations

- Polkit authentication requires a running authentication agent in the desktop
  session; bare window managers need one started manually.
- GNOME shows tray icons only with the AppIndicator extension (Servora degrades
  gracefully).
- Only the three units above are supported by design.
