/**
 * PHP — runtimes on this machine and the version each project uses.
 *
 * Two jobs on one screen: pick the runtime every un-pinned website follows, and
 * override it per project. The core decides everything (which socket exists,
 * what the VirtualHost says); this page only reads it and asks for changes.
 */

import { api, onPlanProgress } from "../lib/ipc.js";
import { icons } from "../lib/icons.js";
import { escapeHtml } from "../lib/format.js";
import { openModal } from "../components/modal.js";
import { getSettings, saveSettings } from "../lib/store.js";
import { inlineSpinner, placeholder } from "../components/ui.js";
import { openPhpInstallDialog } from "../components/phpInstall.js";
import { select } from "../components/select.js";
import { toast, toastError } from "../components/toast.js";

const SOURCE_LABELS = {
  system: "system package",
  remi: "Remi",
  phpenv: "phpenv",
};

export function Php() {
  const element = document.createElement("div");
  // The whole page scrolls and the website list must not grow its own
  // scrollbar. Block layout (not a flex column) so the cards keep their natural
  // height instead of being squashed to fit.
  element.className = "min-h-0 flex-1 space-y-3 overflow-y-auto pr-1";
  element.innerHTML = `
    <section class="card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div class="min-w-0">
        <p data-role="summary" class="text-[13px] font-medium text-ink">Detecting PHP runtimes…</p>
        <p data-role="detail" class="mt-0.5 truncate text-[11.5px] text-muted"></p>
      </div>
      <div class="flex items-center gap-2">
        <span data-role="phpenv-badge" class="badge hidden"><span class="dot"></span>phpenv</span>
        <button data-role="install" class="btn btn-primary hidden">${icons.download(14)}<span>Install PHP</span></button>
        <button data-role="refresh" class="btn">${icons.refresh(14)}<span>Reload</span></button>
      </div>
    </section>

    <section data-role="helper-banner" class="hidden rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-[12px] leading-relaxed text-warn">
      <p>
        The installed helper <span data-role="helper-version" class="font-mono"></span>
        cannot run package installs yet. Update it to use the Install buttons on this page.
      </p>
      <div class="mt-2 flex flex-wrap items-center gap-1.5">
        <button data-role="update-helper" class="btn">${icons.download(14)}<span>Update helper</span></button>
        <span class="text-[11.5px] text-warn/80">Polkit asks for authorization; nothing else changes.</span>
      </div>
    </section>

    <section class="card overflow-hidden">
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-2.5">
        <div class="min-w-0">
          <h2 class="section-title">PHP versions</h2>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-[11.5px] text-muted">Global</span>
          <div data-role="global-select" class="w-52"></div>
        </div>
      </header>
      <div data-role="install-progress" class="hidden border-b border-line bg-panel-soft/40 px-4 py-2.5">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <p class="min-w-0 truncate text-[12px] font-medium text-ink">
            <span data-role="progress-title"></span>
            <span data-role="progress-detail" class="font-normal text-muted"></span>
          </p>
          <span data-role="progress-step" class="flex-none font-mono text-[11.5px] text-muted"></span>
        </div>
        <div
          data-role="progress-track"
          class="progress-track mt-1.5 h-1.5"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow="0"
          aria-label="PHP install progress"
        >
          <div data-role="progress-bar" class="progress-bar" style="width: 0%"></div>
        </div>
      </div>
      <div data-role="runtimes" class="divide-y divide-line/60"></div>
    </section>

    <section class="card overflow-hidden">
      <header class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-2.5">
        <div class="min-w-0">
          <h2 class="section-title">Websites</h2>
          <p data-role="sites-summary" class="text-[11.5px] text-muted">—</p>
        </div>
        <button data-role="apply" class="btn" disabled>${icons.refresh(14)}<span>Apply global to the rest</span></button>
      </header>
      <div data-role="sites" class="divide-y divide-line/60"></div>
      <footer data-role="pager" class="hidden flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2">
        <p data-role="pager-summary" class="text-[11.5px] text-muted"></p>
        <div class="flex items-center gap-1.5">
          <button type="button" data-role="prev" class="btn btn-ghost">
            <span class="inline-flex rotate-90" aria-hidden="true">${icons.chevron(14)}</span><span>Previous</span>
          </button>
          <button type="button" data-role="next" class="btn btn-ghost">
            <span>Next</span><span class="inline-flex -rotate-90" aria-hidden="true">${icons.chevron(14)}</span>
          </button>
        </div>
      </footer>
    </section>

    <ul data-role="notes" class="grid gap-1 px-1 text-[11.5px] leading-relaxed text-muted"></ul>
  `;

  const refs = {
    summary: element.querySelector('[data-role="summary"]'),
    detail: element.querySelector('[data-role="detail"]'),
    phpenvBadge: element.querySelector('[data-role="phpenv-badge"]'),
    refresh: element.querySelector('[data-role="refresh"]'),
    install: element.querySelector('[data-role="install"]'),
    helperBanner: element.querySelector('[data-role="helper-banner"]'),
    helperVersion: element.querySelector('[data-role="helper-version"]'),
    updateHelper: element.querySelector('[data-role="update-helper"]'),
    globalSelect: element.querySelector('[data-role="global-select"]'),
    progress: element.querySelector('[data-role="install-progress"]'),
    progressTitle: element.querySelector('[data-role="progress-title"]'),
    progressDetail: element.querySelector('[data-role="progress-detail"]'),
    progressStep: element.querySelector('[data-role="progress-step"]'),
    progressTrack: element.querySelector('[data-role="progress-track"]'),
    progressBar: element.querySelector('[data-role="progress-bar"]'),
    runtimes: element.querySelector('[data-role="runtimes"]'),
    sites: element.querySelector('[data-role="sites"]'),
    sitesSummary: element.querySelector('[data-role="sites-summary"]'),
    apply: element.querySelector('[data-role="apply"]'),
    pager: element.querySelector('[data-role="pager"]'),
    pagerSummary: element.querySelector('[data-role="pager-summary"]'),
    prev: element.querySelector('[data-role="prev"]'),
    next: element.querySelector('[data-role="next"]'),
    notes: element.querySelector('[data-role="notes"]'),
  };

  const PAGE_SIZE = 10;

  let info = null;
  let helper = null;
  let sites = [];
  let page = 0;
  let live = new Map();
  let busy = false;
  let globalSelect = null;
  let disposed = false;
  let siteSelects = [];

  /**
   * Live state of the install that is running. `total` stays 0 until the helper
   * reports its first step (the plan is built after Polkit authorizes).
   */
  const progress = {
    active: false,
    failed: false,
    label: "",
    description: "Waiting for authorization…",
    index: 0,
    total: 0,
    finished: 0,
    startedAt: 0,
    ticker: null,
  };

  /** `remi-8.2` → `8.2`, `system` → `system`, `phpenv-8.4.1` → `8.4.1`. */
  function shortVersion(selector) {
    if (!selector) return "—";
    const prefix = ["remi-", "phpenv-"].find((candidate) => selector.startsWith(candidate));
    return prefix ? selector.slice(prefix.length) : selector;
  }

  function runtimeFor(selector) {
    return (info?.runtimes ?? []).find((runtime) => runtime.id === selector) ?? null;
  }

  /**
   * Options for a website picker. A version that is pinned but no longer
   * installed stays visible instead of collapsing to an empty trigger.
   */
  function siteOptions(pinned) {
    const options = pickerOptions("Use global");
    if (pinned && !options.some((option) => option.value === pinned)) {
      options.push({ value: pinned, label: `${shortVersion(pinned)} · not installed` });
    }
    return options;
  }

  function pickerOptions(extraLabel) {
    const effective = runtimeFor(info?.effectiveId);
    return [
      {
        value: "",
        label: `${extraLabel}${effective ? ` (${effective.version})` : ""}`,
      },
      ...(info?.runtimes ?? []).map((runtime) => ({
        value: runtime.id,
        label: `${runtime.label}${runtime.poolReady ? "" : " · no pool"}`,
      })),
    ];
  }

  function elapsedLabel() {
    const seconds = Math.max(0, Math.round((Date.now() - progress.startedAt) / 1000));
    if (seconds < 60) return `${seconds}s`;
    return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  }

  /** 100% only once every step has reported back. */
  function progressPercent() {
    if (progress.total === 0) return 6;
    return Math.min(100, Math.round((progress.finished / progress.total) * 100));
  }

  function renderProgress() {
    refs.progress.classList.toggle("hidden", !progress.active);
    if (!progress.active) return;

    const percent = progressPercent();
    refs.progressTitle.textContent = progress.label ? `Installing ${progress.label}` : "Installing PHP";
    refs.progressDetail.textContent = progress.description ? ` · ${progress.description}` : "";
    refs.progressStep.textContent = progress.total
      ? `step ${Math.min(progress.index, progress.total)}/${progress.total} · ${elapsedLabel()}`
      : elapsedLabel();

    refs.progressBar.style.width = `${percent}%`;
    refs.progressBar.classList.toggle("is-working", percent < 100);
    refs.progressBar.classList.toggle("is-done", percent >= 100 && !progress.failed);
    refs.progressBar.classList.toggle("is-failed", progress.failed === true);
    refs.progressTrack.setAttribute("aria-valuenow", String(percent));
  }

  function startProgress(label) {
    progress.active = true;
    progress.failed = false;
    progress.label = label;
    progress.description = "Waiting for authorization…";
    progress.index = 0;
    progress.total = 0;
    progress.finished = 0;
    progress.startedAt = Date.now();
    renderProgress();
    clearInterval(progress.ticker);
    progress.ticker = setInterval(renderProgress, 1000);
  }

  /** `done` keeps the full bar for a moment; a failure stays red a bit longer. */
  function finishProgress({ failed = false } = {}) {
    progress.failed = failed;
    progress.description = failed ? "Failed" : "Done";
    progress.finished = failed ? progress.finished : progress.total || progress.finished;
    renderProgress();
    clearInterval(progress.ticker);
    progress.ticker = null;
    setTimeout(() => {
      if (disposed) return;
      progress.active = false;
      refs.progress.classList.add("hidden");
    }, failed ? 2400 : 900);
  }

  /** One event per step start/finish, streamed by the helper through Rust. */
  function applyProgressEvent(event) {
    if (!progress.active || disposed) return;
    progress.total = Number(event.total) || progress.total;
    progress.index = Number(event.index) || progress.index;
    if (event.description) progress.description = event.description;
    if (event.state === "finished") {
      progress.finished = Math.max(progress.finished, Number(event.index) || 0);
      if (event.succeeded === false) progress.failed = true;
    }
    renderProgress();
  }

  function renderHelper() {
    const outdated = Boolean(helper?.outdated);
    refs.helperBanner.classList.toggle("hidden", !outdated);
    if (!outdated) return;
    refs.helperVersion.textContent = helper.installedVersion
      ? `(${helper.installedVersion}, plan-api ${helper.planApi}/${helper.requiredPlanApi})`
      : `(${helper.path})`;
    refs.updateHelper.disabled = !helper.canUpdate;
    refs.updateHelper.title = helper.canUpdate
      ? `Install ${helper.bundledPath} as ${helper.path}`
      : "This build does not ship a helper binary; reinstall Servora from its package";
  }

  async function updateHelper() {
    if (busy) return;
    busy = true;
    refs.updateHelper.disabled = true;
    refs.updateHelper.lastElementChild.textContent = "Updating…";
    try {
      helper = await api.updateHelper();
      toast({
        tone: helper?.outdated ? "warn" : "success",
        title: helper?.outdated ? "The helper is still outdated" : "Helper updated",
        message: helper?.outdated
          ? "The installed binary did not report the new plan format."
          : "One-click PHP installs are available now.",
        timeout: 6000,
      });
    } catch (error) {
      toastError(error, "Could not update the helper");
    } finally {
      busy = false;
      refs.updateHelper.disabled = false;
      refs.updateHelper.lastElementChild.textContent = "Update helper";
      await load();
    }
  }

  function renderHeader() {
    const effective = runtimeFor(info?.effectiveId);
    refs.summary.textContent = effective
      ? `Global: ${effective.label}`
      : "No PHP runtime was found on this machine";
    refs.detail.textContent = effective
      ? `${effective.poolReady ? effective.fpmSocket : `${effective.fpmSocket ?? "no socket"} (not running)`}`
      : "Apache keeps its built-in PHP handler until php-fpm is installed.";
    refs.detail.title = refs.detail.textContent;

    refs.install.classList.toggle("hidden", (info?.runtimes ?? []).length > 0);
    refs.phpenvBadge.classList.toggle("hidden", !info?.phpenv?.available);
    refs.phpenvBadge.title = info?.phpenv?.root
      ? `phpenv at ${info.phpenv.root}${info.phpenv.globalVersion ? ` · CLI global ${info.phpenv.globalVersion}` : ""}`
      : "";

    if (info) {
      if (globalSelect) globalSelect.unmount?.();
      const saved = getSettings().phpVersion ?? "";
      const options = pickerOptions("Automatic");
      if (saved && !options.some((option) => option.value === saved)) {
        options.push({ value: saved, label: `${shortVersion(saved)} · not installed` });
      }
      globalSelect = select({
        options,
        value: saved,
        ariaLabel: "Global PHP version",
        align: "end",
        onChange: (value) => setGlobal(value || null),
      });
      refs.globalSelect.replaceChildren(globalSelect.element);
    }

    refs.notes.replaceChildren();
    for (const note of info?.notes ?? []) {
      const item = document.createElement("li");
      item.textContent = `• ${note}`;
      refs.notes.append(item);
    }
    if (info?.warning) {
      const item = document.createElement("li");
      item.className = "text-warn";
      item.textContent = `• ${info.warning}`;
      refs.notes.append(item);
    }
  }

  /** Row for an installed runtime: pool state, global marker and its actions. */
  /** Modules, php.ini location and the settings that matter for a framework. */
  async function showRuntimeDetails(runtime) {
    const modal = openModal({
      title: runtime.label,
      description: runtime.binary ?? "No PHP CLI was found for this runtime",
      width: "max-w-2xl",
      body: `<div class="flex items-center justify-center gap-2 py-6 text-[12.5px] text-muted">${inlineSpinner(14)} Reading the build…</div>`,
      actions: [{ label: "Close", onClick: (controller) => controller.close() }],
    });

    let details;
    try {
      details = await api.getPhpRuntimeDetails(runtime.id);
    } catch (error) {
      modal.body.innerHTML = `<p class="text-[12.5px] leading-relaxed text-err">${escapeHtml(
        error.message,
      )}</p>${error.hint ? `<p class="mt-1 text-[11.5px] text-muted">${escapeHtml(error.hint)}</p>` : ""}`;
      return;
    }

    const missing = new Set(details.missingExtensions ?? []);
    const chips = (details.extensions ?? [])
      .map(
        (extension) =>
          `<span class="badge ${missing.has(extension) ? "state-failed" : ""}">${escapeHtml(extension)}</span>`,
      )
      .join("");
    const settings = details.settings ?? [];

    modal.body.innerHTML = `
      <div class="grid gap-4">
        <section>
          <h3 class="section-title">Build</h3>
          <dl class="mt-1.5 grid gap-x-4 gap-y-1 text-[12px] sm:grid-cols-[120px_1fr]">
            <dt class="text-muted">CLI</dt>
            <dd class="min-w-0 break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(runtime.binary ?? "—")}</dd>
            <dt class="text-muted">PHP-FPM</dt>
            <dd class="min-w-0 break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(runtime.fpmBinary ?? "not installed")}</dd>
            <dt class="text-muted">Socket</dt>
            <dd class="min-w-0 break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(runtime.fpmSocket ?? "—")}</dd>
            <dt class="text-muted">Unit</dt>
            <dd class="font-mono text-[11.5px] text-ink-soft">${escapeHtml(runtime.unit ?? "none (CLI only)")}</dd>
            <dt class="text-muted">Source</dt>
            <dd class="text-[12px] text-ink-soft">${escapeHtml(SOURCE_LABELS[runtime.source] ?? runtime.source)}</dd>
          </dl>
        </section>

        <section>
          <h3 class="section-title">php.ini</h3>
          <p class="mt-1.5 break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(
            details.iniFile ?? "no php.ini loaded — the built-in defaults apply",
          )}</p>
          ${
            details.iniScanDir
              ? `<p class="mt-0.5 break-all font-mono text-[11px] text-muted">scan dir: ${escapeHtml(details.iniScanDir)}</p>`
              : ""
          }
          ${
            settings.length
              ? `<table class="data-table mt-2">
                  <thead><tr><th>Setting</th><th>Value</th></tr></thead>
                  <tbody>${settings
                    .map(
                      (setting) =>
                        `<tr><td class="cell-mono">${escapeHtml(setting.key)}</td><td class="cell-mono">${escapeHtml(setting.value)}</td></tr>`,
                    )
                    .join("")}</tbody>
                </table>`
              : `<p class="mt-1.5 text-[12px] text-muted">The CLI did not report any settings.</p>`
          }
          <p class="mt-2 text-[11.5px] leading-relaxed text-muted">
            These are the CLI values. The pool reads the same php.ini unless its service sets
            <code class="font-mono">-c</code> or <code class="font-mono">PHP_INI_SCAN_DIR</code>.
          </p>
        </section>

        <section>
          <div class="flex items-center justify-between gap-2">
            <h3 class="section-title">Extensions</h3>
            <span class="text-[11px] text-muted">${(details.extensions ?? []).length} loaded${
              missing.size ? ` · ${missing.size} required missing` : ""
            }</span>
          </div>
          <div class="mt-1.5 flex flex-wrap gap-1">${chips || `<span class="text-[12px] text-muted">No modules reported.</span>`}</div>
        </section>
      </div>`;
  }

  function runtimeRow(runtime) {
    const row = document.createElement("article");
    row.className = "flex flex-wrap items-center gap-3 px-4 py-3";
    row.dataset.runtime = runtime.id;
    // The backend sets `canStart` (pool stopped, unit installed); keep a
    // fallback in case an older payload arrives without it.
    const canStart =
      runtime.canStart ?? (!runtime.poolReady && runtime.unitInstalled && Boolean(runtime.unit));
    runtime.canStart = canStart;
    const isGlobal = (getSettings().phpVersion ?? "") === runtime.id;
    const isEffective = info?.effectiveId === runtime.id;
    // phpenv builds are CLI only until someone gives them a pool by hand.
    const needsRecipe = runtime.source === "phpenv" && !runtime.poolReady;
    // A bare php-fpm has no mbstring/pdo_mysql: framework pages answer 500.
    const missing = runtime.source === "phpenv" ? [] : (runtime.missingExtensions ?? []);
    const canFixExtensions = missing.length > 0;
    // phpenv builds are deleted with `phpenv uninstall`, never by dnf.
    const canRemove = runtime.source !== "phpenv";
    row.innerHTML = `
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h3 class="truncate text-[13px] font-medium text-ink">${escapeHtml(runtime.label)}</h3>
          <span class="badge ${runtime.poolReady ? "state-active" : "state-inactive"}">
            <span class="dot"></span>${
              runtime.poolReady ? "Pool ready" : needsRecipe ? "CLI only" : "No pool"
            }
          </span>
          ${isGlobal ? '<span class="badge">Global</span>' : ""}
          ${!isGlobal && isEffective ? '<span class="badge">Default</span>' : ""}
          ${
            canFixExtensions
              ? `<span class="badge state-pending" title="Missing PHP extensions: ${escapeHtml(
                  missing.join(", "),
                )}"><span class="dot"></span>Missing ${escapeHtml(missing.join(", "))}</span>`
              : ""
          }
        </div>
        <p class="mt-0.5 truncate font-mono text-[11px] text-muted" title="${escapeHtml(runtime.fpmSocket ?? "")}">
          ${escapeHtml(runtime.fpmSocket ?? "no socket")}${
            runtime.unit ? ` · ${escapeHtml(runtime.unit)}` : " · no systemd unit"
          }
        </p>
      </div>
      <div class="ml-auto flex flex-wrap items-center gap-1">
        ${
          runtime.canStart
            ? `<button type="button" data-start-pool class="chip">${icons.play(14)}<span>Start pool</span></button>`
            : ""
        }
        ${
          needsRecipe
            ? `<button type="button" data-pool-recipe class="chip" title="Commands that give this build a php-fpm pool Apache can use">${icons.copy(14)}<span>Pool recipe</span></button>`
            : ""
        }
        ${
          canFixExtensions
            ? `<button type="button" data-fix-extensions class="chip chip-ok" title="Install ${escapeHtml(
                missing.join(", "),
              )} and restart the pool">${icons.download(14)}<span>Install extensions</span></button>`
            : ""
        }
        <button type="button" data-runtime-details class="chip" title="Modules, php.ini and its settings">${icons.info(14)}<span>Details</span></button>
        <button type="button" data-use-global class="chip" ${isGlobal ? "disabled" : ""}>
          ${isGlobal ? icons.check(14) : icons.globe(14)}<span>${isGlobal ? "In use" : "Use globally"}</span>
        </button>
        ${
          canRemove
            ? `<button type="button" data-remove-php class="chip chip-danger" title="Remove this PHP version">${icons.trash?.(14) ?? ""}<span>Remove</span></button>`
            : ""
        }
      </div>
    `;
    row.querySelector("[data-use-global]").addEventListener("click", () => setGlobal(runtime.id));
    row
      .querySelector("[data-runtime-details]")
      ?.addEventListener("click", () => showRuntimeDetails(runtime));
    row.querySelector("[data-start-pool]")?.addEventListener("click", () => startPool(runtime));
    row
      .querySelector("[data-pool-recipe]")
      ?.addEventListener("click", () => showPoolRecipe(runtime));
    row
      .querySelector("[data-fix-extensions]")
      ?.addEventListener("click", (event) => installExtensions(runtime, event.currentTarget));
    row
      .querySelector("[data-remove-php]")
      ?.addEventListener("click", () => confirmRemove(runtime));
    return row;
  }

  /** Row for a catalogue version that is not installed: just an Install button. */
  function missingRow(entry) {
    const row = document.createElement("article");
    row.className = "flex flex-wrap items-center gap-3 px-4 py-3";
    row.dataset.version = entry.version;
    row.dataset.missing = "true";
    // The backend asks dnf which builds the Remi repository still has on this
    // Fedora release. `installable: false` means the phpNN-php-* packages do not
    // exist here, so the Install action would only produce
    // "No match for argument: php74-php-fpm".
    const unavailable = entry.installable === false;
    row.innerHTML = `
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h3 class="truncate text-[13px] font-medium ${unavailable ? "text-muted" : "text-ink"}">${escapeHtml(entry.label)}</h3>
          <span class="badge state-inactive"><span class="dot"></span>Not installed</span>
          ${
            unavailable
              ? `<span class="badge state-failed" title="${escapeHtml(entry.unavailableReason ?? "")}">${icons.alert(11)}<span>Unavailable</span></span>`
              : ""
          }
        </div>
        <p class="mt-0.5 truncate font-mono text-[11px] text-muted">${escapeHtml(entry.unit ?? "no systemd unit")}</p>
        ${
          unavailable && entry.unavailableReason
            ? `<p class="mt-1 text-[11px] leading-relaxed text-warn">${escapeHtml(entry.unavailableReason)}</p>`
            : ""
        }
      </div>
      <div class="ml-auto flex items-center gap-1">
        <button type="button" data-copy-command class="chip" title="Copy the dnf command instead">${icons.copy(14)}<span>Copy</span></button>
        <button type="button" data-install class="chip chip-ok" ${
          unavailable
            ? `disabled title="${escapeHtml(entry.unavailableReason ?? "not available on this Fedora release")}"`
            : ""
        }>${icons.download(14)}<span>Install</span></button>
      </div>
    `;
    row.querySelector("[data-install]").addEventListener("click", () => installVersion(entry));
    row
      .querySelector("[data-copy-command]")
      .addEventListener("click", () => showInstallCommand(entry));
    return row;
  }

  /**
   * The versions card: every PHP Servora knows about, installed or not, followed
   * by detected runtimes the catalogue does not cover (phpenv builds).
   */
  function renderVersions() {
    refs.runtimes.replaceChildren();

    const catalog = info?.catalog ?? [];
    const installed = info?.runtimes ?? [];
    const covered = new Set(catalog.map((entry) => entry.runtimeId).filter(Boolean));
    const extra = installed.filter((runtime) => !covered.has(runtime.id));

    if (catalog.length === 0 && installed.length === 0) {
      refs.runtimes.append(
        placeholder({
          icon: icons.code(22),
          title: "No PHP runtime found",
          message:
            "Servora can install the distribution PHP-FPM for you — Polkit will ask first. You can also run the command yourself.",
          action: { label: "Install PHP", onClick: () => showInstall() },
        }),
      );
      return;
    }

    for (const entry of catalog) {
      if (!entry.installed) {
        refs.runtimes.append(missingRow(entry));
        continue;
      }
      const runtime = installed.find((candidate) => candidate.id === entry.runtimeId);
      if (runtime) {
        refs.runtimes.append(runtimeRow(runtime));
      }
    }
    for (const runtime of extra) refs.runtimes.append(runtimeRow(runtime));
  }

  function pageCount() {
    return Math.max(1, Math.ceil(sites.length / PAGE_SIZE));
  }

  function renderSites() {
    for (const picker of siteSelects) picker.unmount?.();
    siteSelects = [];
    refs.sites.replaceChildren();
    refs.sitesSummary.textContent = sites.length
      ? `${sites.length} website${sites.length === 1 ? "" : "s"} · ${sites.filter((site) => site.phpVersion).length} pinned`
      : "No websites yet";

    if (sites.length === 0) {
      refs.sites.className = "px-4";
      refs.sites.append(
        placeholder({
          icon: icons.globe(20),
          title: "No websites to configure",
          message: "Create a website first; its PHP version appears here.",
        }),
      );
      refs.pager.classList.add("hidden");
      refs.pager.classList.remove("flex");
      return;
    }

    // The list is paginated so the card stays short: the page itself is what
    // scrolls, never the section.
    const pages = pageCount();
    page = Math.min(Math.max(0, page), pages - 1);
    const start = page * PAGE_SIZE;
    const visible = sites.slice(start, start + PAGE_SIZE);

    refs.sites.className = "";
    refs.pager.classList.toggle("hidden", pages <= 1);
    refs.pager.classList.toggle("flex", pages > 1);
    refs.pagerSummary.textContent = `Showing ${start + 1}–${start + visible.length} of ${sites.length} · page ${page + 1} of ${pages}`;
    refs.prev.disabled = page === 0;
    refs.next.disabled = page >= pages - 1;
    refs.prev.classList.toggle("opacity-40", page === 0);
    refs.next.classList.toggle("opacity-40", page >= pages - 1);

    for (const site of visible) {
      const row = document.createElement("article");
      row.className = `flex flex-wrap items-center gap-3 border-t border-line/60 px-4 py-3 first:border-t-0`;
      row.dataset.website = site.id;
      const marker = live.get(site.id) ?? null;
      const pinned = site.phpVersion;
      const effective = marker ?? pinned ?? info?.effectiveId ?? null;
      row.innerHTML = `
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h3 class="truncate text-[13px] font-medium text-ink">${escapeHtml(site.name)}</h3>
            <span class="badge ${pinned ? "state-active" : ""}">
              <span class="dot"></span>${pinned ? `Pinned ${escapeHtml(shortVersion(pinned))}` : "Follows global"}
            </span>
          </div>
          <p class="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted">
            <span class="font-mono">${escapeHtml(site.domain)}</span>
            <span aria-hidden="true">·</span>
            <span>${marker ? `serving PHP ${escapeHtml(shortVersion(marker))}` : "no PHP handler in the VirtualHost"}</span>
          </p>
        </div>
        <div data-role="site-select" class="w-56 shrink-0"></div>
      `;

      const picker = select({
        options: siteOptions(pinned),
        value: pinned ?? "",
        ariaLabel: `PHP version for ${site.name}`,
        align: "end",
        onChange: (value) => setSiteVersion(site, value || null),
      });
      row.querySelector('[data-role="site-select"]').append(picker.element);
      siteSelects.push(picker);
      row.title = effective ? `Effective runtime: ${effective}` : "";
      refs.sites.append(row);
    }
  }

  function goToPage(next) {
    const target = Math.min(Math.max(0, next), pageCount() - 1);
    if (target === page) return;
    page = target;
    renderSites();
    refs.sites.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  async function load() {
    if (disposed) return;
    refs.apply.disabled = true;
    refs.sites.className = "";
    refs.sites.innerHTML = `<div class="flex items-center justify-center gap-2 py-10 text-[12.5px] text-muted">${inlineSpinner(15)} Reading PHP runtimes and websites…</div>`;

    try {
      const [phpInfo, websites, helperStatus] = await Promise.all([
        api.getPhpRuntimes(),
        api.getWebsites(),
        api.getHelperStatus().catch(() => null),
      ]);
      info = phpInfo;
      helper = helperStatus;
      renderHelper();
      sites = websites ?? [];
      live = new Map();
      await Promise.all(
        sites.map(async (site) => {
          try {
            const parsed = await api.getVirtualhostStatus(site.domain);
            if (parsed?.phpVersion) live.set(site.id, parsed.phpVersion);
          } catch {
            // A missing or unreadable file is reported by the Websites page.
          }
        }),
      );
      if (disposed) return;
      renderHeader();
      renderVersions();
      renderSites();
      refs.apply.disabled = busy || sites.length === 0;
    } catch (error) {
      if (disposed) return;
      refs.summary.textContent = "PHP runtimes could not be read";
      refs.detail.textContent = error.message;
      refs.runtimes.replaceChildren();
      refs.sites.className = "px-4";
      refs.sites.replaceChildren(
        placeholder({
          icon: icons.alert(20),
          tone: "danger",
          title: "The PHP configuration could not be loaded",
          message: error.message + (error.hint ? ` — ${error.hint}` : ""),
          action: { label: "Try again", onClick: () => load() },
        }),
      );
    }
  }

  async function setGlobal(version) {
    if (busy) return;
    busy = true;
    refs.apply.disabled = true;
    try {
      // Through the store so every other page sees the new global version.
      await saveSettings({ phpVersion: version });
      toast({
        tone: "success",
        title: version ? `Global PHP set to ${version}` : "Global PHP set to automatic",
        message: "Websites that follow the global version are rewritten when you press Apply.",
        timeout: 4200,
      });
    } catch (error) {
      toastError(error, "Could not change the global PHP version");
    } finally {
      busy = false;
      await load();
    }
  }

  async function setSiteVersion(site, version) {
    if (busy) return;
    busy = true;
    refs.apply.disabled = true;
    try {
      const report = await api.setWebsitePhpVersion({ website: site.id, phpVersion: version });
      const warnings = report?.warnings ?? [];
      toast({
        tone: report?.success === false ? "error" : warnings.length ? "warn" : "success",
        title:
          report?.success === false
            ? `Could not change the PHP version of ${site.name}`
            : version
              ? `${site.name}: PHP ${shortVersion(version)}`
              : `${site.name}: follows the global version`,
        message: report?.success === false ? report?.message : warnings[0] ?? null,
        timeout: warnings.length ? 8000 : 3200,
      });
    } catch (error) {
      toastError(error, `Could not change the PHP version of ${site.name}`);
    } finally {
      busy = false;
      await load();
    }
  }

  /** Install recipes, shown when the machine has no PHP runtime at all. */
  function showInstall() {
    const system = (info?.catalog ?? []).find((entry) => entry.selector === "system");
    if (system && !system.installed) {
      // The distribution package is the shortest path to a working PHP.
      installVersion(system);
      return;
    }
    openPhpInstallDialog({ hints: info?.installHints ?? [], onReload: () => load() });
  }

  /** Fallback for anyone who would rather run the command themselves. */
  function showInstallCommand(entry) {
    openPhpInstallDialog({
      hints: [{ label: entry.label, command: entry.command, note: entry.note ?? null }],
      onReload: () => load(),
    });
  }

  /**
   * Install one version with dnf, through the privileged helper.
   *
   * Servora asks Polkit for authorization; nothing is installed silently and the
   * helper only accepts PHP packages.
   */
  /** Install `phpNN-php-mbstring` and friends, then restart the pool. */
  async function installExtensions(runtime, button) {
    if (busy) return;
    busy = true;
    startProgress(runtime.label);
    for (const other of refs.runtimes.querySelectorAll("[data-fix-extensions]")) {
      other.disabled = true;
    }
    try {
      const report = await api.installPhpExtensions(runtime.id);
      if (report?.success === false) {
        finishProgress({ failed: true });
        toast({
          tone: "error",
          title: `Could not install extensions for ${runtime.label}`,
          message: report?.message ?? "dnf reported an error",
          hint: `Run it by hand: sudo dnf install -y ${(report?.packages ?? []).join(" ")}`,
          timeout: 20000,
        });
      } else {
        finishProgress({});
        toast({
          tone: "success",
          title: `Extensions installed for ${runtime.label}`,
          message: report?.poolRestartError
            ? `The pool could not be restarted: ${report.poolRestartError}. Use Start pool to reload it.`
            : `Restarted ${report?.unit ?? "the pool"}; pages that answered 500 should load now.`,
          timeout: 6000,
        });
      }
    } catch (error) {
      finishProgress({ failed: true });
      toastError(error, `Could not install extensions for ${runtime.label}`);
    } finally {
      busy = false;
      if (button) button.disabled = false;
      await load();
    }
  }

  /** Who still points at this runtime: it cannot go away while they do. */
  function runtimeUsers(runtime) {
    const users = [];
    if ((getSettings().phpVersion ?? "") === runtime.id) users.push("the global PHP version");
    for (const site of sites) {
      if (site.phpVersion === runtime.id) users.push(`${site.name} (${site.domain})`);
    }
    return users;
  }

  /** Removal needs a stop-and-confirm: the pool dies with the packages. */
  function confirmRemove(runtime) {
    const users = runtimeUsers(runtime);
    const packages = runtime.removalPackages ?? [];
    const body = document.createElement("div");
    body.className = "grid gap-3 text-[12.5px] leading-relaxed text-ink-soft";
    body.innerHTML = `
      <p>
        This stops <code class="font-mono text-[12px] text-ink">${escapeHtml(
          runtime.unit ?? "the pool",
        )}</code> and runs
        <code class="font-mono text-[12px] text-ink">dnf remove -y</code>. Files of other PHP
        versions are not touched.
      </p>
      ${
        users.length
          ? `<div class="rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-3 text-warn">
               Still in use by ${escapeHtml(users.join(", "))}. Choose another version for
               ${users.length === 1 ? "it" : "them"} first — Servora refuses to leave a
               VirtualHost pointing at a socket that no longer exists.
             </div>`
          : `<div class="rounded-xl border border-err/40 bg-err/10 px-3.5 py-3 text-err">
               Every website on this version stops working until it is installed again.
             </div>`
      }
      ${
        packages.length
          ? `<div>
               <h3 class="section-title">Packages</h3>
               <code class="mt-1 block break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(
                 packages.join(" "),
               )}</code>
             </div>`
          : ""
      }
    `;

    const modal = openModal({
      title: `Remove ${runtime.label}?`,
      description: "The pool is stopped first; dnf then removes the packages.",
      body,
      width: "max-w-xl",
      actions: [
        { label: "Cancel", onClick: (dialog) => dialog.close() },
        {
          label: "Remove",
          tone: "danger",
          disabled: users.length > 0,
          onClick: (dialog) => {
            dialog.close();
            removeVersion(runtime);
          },
        },
      ],
    });
    return modal;
  }

  async function removeVersion(runtime) {
    if (busy) return;
    busy = true;
    startProgress(runtime.label);
    for (const button of refs.runtimes.querySelectorAll("[data-remove-php]")) {
      button.disabled = true;
    }
    try {
      const report = await api.removePhpVersion(runtime.id);
      if (report?.success === false) {
        finishProgress({ failed: true });
        toast({
          tone: "error",
          title: `${runtime.label} could not be removed`,
          message: report?.message ?? "dnf reported an error",
          hint: `Run it by hand: sudo dnf remove -y ${(report?.packages ?? runtime.removalPackages ?? []).join(" ")}`,
          timeout: 20000,
        });
      } else {
        finishProgress({});
        toast({
          tone: "success",
          title: `${runtime.label} removed`,
          message: "Pick another version for the sites that used it, then reload Apache.",
          timeout: 6000,
        });
      }
    } catch (error) {
      finishProgress({ failed: true });
      toastError(error, `Could not remove ${runtime.label}`);
    } finally {
      busy = false;
      await load();
    }
  }

  /** phpenv builds have no unit; show the tested commands that create one. */
  async function showPoolRecipe(runtime) {
    let recipe = null;
    try {
      recipe = await api.getPhpPoolRecipe(runtime.id);
    } catch (error) {
      toastError(error, `Could not build a recipe for ${runtime.label}`);
      return;
    }
    openPhpInstallDialog({
      title: `Pool recipe for ${runtime.label}`,
      description: `Creates ${recipe?.unit ?? "a systemd unit"} and the socket Servora watches (${
        recipe?.socket ?? "—"
      }). Run the steps in order, then press Reload.`,
      hints: (recipe?.steps ?? []).map((step) => ({
        label: step.label,
        command: step.command,
        note: step.note,
      })),
      onReload: () => load(),
    });
  }

  async function installVersion(entry) {
    if (busy) return;
    if (entry.installed) return;
    // The row disables the button already; this keeps the keyboard and the
    // palette honest too, and explains why instead of running dnf.
    if (entry.installable === false) {
      toast({
        tone: "warn",
        title: `${entry.label} is not available here`,
        message: entry.unavailableReason ?? "This Fedora release does not build that version.",
        timeout: 9000,
      });
      return;
    }
    busy = true;
    refs.install.disabled = true;
    for (const button of refs.runtimes.querySelectorAll("[data-install]")) button.disabled = true;
    startProgress(entry.label);

    toast({
      tone: "info",
      title: `Installing ${entry.label}`,
      message: "Approve the Polkit prompt if it appears; dnf can take a minute.",
      timeout: 8000,
    });

    try {
      const report = await api.installPhpVersion(entry.selector);
      if (report?.success === false) {
        const details = [report?.message, ...(report?.warnings ?? [])]
          .filter((line) => Boolean(line))
          .join(" · ");
        toast({
          tone: "error",
          title: `${entry.label} could not be installed`,
          message: details || "dnf reported an error",
          hint: "Copy the command to run it in a terminal, or check the app log (~/.local/state/servora).",
          timeout: 20000,
        });
      } else {
        toast({
          tone: "success",
          title: `${entry.label} installed`,
          message: "Start its pool to serve websites with it.",
          timeout: 5200,
        });
        // dnf finished; give the unit files a moment, then re-detect.
        for (let attempt = 0; attempt < 10; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          const fresh = await api.getPhpRuntimes();
          info = fresh;
          if ((fresh.runtimes ?? []).some((runtime) => runtime.id === entry.runtimeId || runtime.version?.startsWith(`${entry.version}.`))) break;
        }
      }
    } catch (error) {
      toastError(error, `Could not install ${entry.label}`);
      finishProgress({ failed: true });
      busy = false;
      refs.install.disabled = false;
      await load();
      return;
    }

    const failed = progress.failed;
    finishProgress({ failed });
    busy = false;
    refs.install.disabled = false;
    await load();
  }

  async function startPool(runtime) {
    if (busy) return;
    busy = true;
    refs.apply.disabled = true;
    try {
      const status = await api.startPhpPool(runtime.id);
      toast({
        tone: status?.started === false ? "info" : "success",
        title:
          status?.started === false
            ? `${runtime.label} is already running`
            : `Started ${status?.unit ?? runtime.unit}`,
        message: status?.started === false ? null : "Waiting for the pool socket…",
        timeout: 3200,
      });
      // Give systemd a moment to create the socket before re-reading it.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const info2 = await api.getPhpRuntimes();
        const updated = (info2.runtimes ?? []).find((entry) => entry.id === runtime.id);
        info = info2;
        if (updated?.poolReady) break;
      }
      if (!(info.runtimes ?? []).find((entry) => entry.id === runtime.id)?.poolReady) {
        toast({
          tone: "warn",
          title: "The pool started but its socket is not there yet",
          message: `${runtime.unit} is active but ${runtime.fpmSocket ?? "the socket"} is missing — check the unit's own listen path.`,
          timeout: 9000,
        });
      }
    } catch (error) {
      toastError(error, `Could not start ${runtime.unit ?? runtime.label}`);
    } finally {
      busy = false;
      await load();
    }
  }

  async function applyGlobal() {
    if (busy) return;
    busy = true;
    refs.apply.disabled = true;
    refs.apply.lastElementChild.textContent = "Applying…";
    try {
      const result = await api.applyGlobalPhpVersion();
      const done = result.updated?.length ?? 0;
      const failed = result.failed?.length ?? 0;
      toast({
        tone: failed ? "warn" : "success",
        title: failed
          ? `${done} updated, ${failed} failed`
          : `${done} website${done === 1 ? "" : "s"} now use the global version`,
        message: failed ? result.failed.join(" · ") : null,
        timeout: failed ? 9000 : 3600,
      });
    } catch (error) {
      toastError(error, "Could not apply the global PHP version");
    } finally {
      busy = false;
      refs.apply.lastElementChild.textContent = "Apply global to the rest";
      await load();
    }
  }

  refs.prev.addEventListener("click", () => goToPage(page - 1));
  refs.next.addEventListener("click", () => goToPage(page + 1));
  refs.refresh.addEventListener("click", () => load());
  refs.install.addEventListener("click", () => showInstall());
  refs.updateHelper.addEventListener("click", updateHelper);
  refs.apply.addEventListener("click", applyGlobal);

  // Step events from the helper arrive while `installPhpVersion` is still running.
  const stopProgress = onPlanProgress(applyProgressEvent);

  return {
    element,
    refresh: () => load(),
    commands: () => [
      { label: "Install a PHP version", group: "PHP", icon: icons.download, run: showInstall },
      { label: "Reload the PHP runtimes", group: "PHP", icon: icons.refresh, run: () => load() },
      ...(info?.runtimes ?? []).map((runtime) => ({
        label: `Inspect ${runtime.label}`,
        hint: runtime.binary ?? undefined,
        group: "PHP",
        icon: icons.info,
        run: () => showRuntimeDetails(runtime),
      })),
    ],
    mount() {
      load();
    },
    unmount() {
      disposed = true;
      stopProgress();
      clearInterval(progress.ticker);
      progress.ticker = null;
      globalSelect?.unmount?.();
      for (const picker of siteSelects) picker.unmount?.();
      siteSelects = [];
    },
  };
}
