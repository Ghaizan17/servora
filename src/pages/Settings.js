/**
 * Settings page — appearance, behaviour and application information.
 *
 * Every control saves immediately (validated by Rust) and reverts on failure,
 * so the stored configuration is always the configuration in effect.
 */
import { api } from "../lib/ipc.js";
import { escapeHtml } from "../lib/format.js";
import { icons } from "../lib/icons.js";
import { getSettings, saveSettings, subscribe } from "../lib/store.js";
import { switchRow } from "../components/ui.js";
import { select } from "../components/select.js";
import { toast, toastError } from "../components/toast.js";

const THEMES = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
  { id: "system", label: "System" },
];

/** Text-size steps, in percent of the default size. */
const TEXT_SIZES = [
  { percent: 90, label: "Small" },
  { percent: 100, label: "Default" },
  { percent: 115, label: "Large" },
  { percent: 130, label: "Larger" },
];

export function Settings() {
  const element = document.createElement("div");
  element.className = "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto";
  element.innerHTML = `
    <div class="relative max-w-sm">
      <span class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted">${icons.search(14)}</span>
      <input data-role="filter" class="field w-full pl-8" type="search" placeholder="Search settings…" spellcheck="false" autocomplete="off" aria-label="Search settings" />
    </div>
    <p data-role="filter-empty" class="hidden text-[12px] text-muted"></p>

    <div class="grid items-start gap-4 lg:grid-cols-2">
      <section class="card px-5 py-4">
        <h2 class="section-title">Appearance</h2>
        <p class="mt-1 text-[12px] text-muted">Servora is dark-first; pick the theme that fits your desktop.</p>
        <div class="mt-3 flex items-center justify-between gap-4 py-2">
          <div>
            <p class="text-[13px] font-medium text-ink">Theme</p>
            <p class="mt-0.5 text-[12px] text-muted">Applies to the whole application.</p>
          </div>
          <div class="segmented" role="group" aria-label="Theme">
            ${THEMES.map(
              (theme) =>
                `<button data-theme="${theme.id}" aria-pressed="${theme.id === "dark"}">${theme.label}</button>`,
            ).join("")}
          </div>
        </div>
        <div class="flex items-center justify-between gap-4 border-t border-line/60 py-2 pt-3">
          <div class="min-w-0">
            <p class="text-[13px] font-medium text-ink">Text size</p>
            <p class="mt-0.5 text-[12px] text-muted">Zooms the whole interface, so long labels stay readable.</p>
          </div>
          <div class="segmented shrink-0" role="group" aria-label="Text size">
            ${TEXT_SIZES.map(
              (size) =>
                `<button data-text-size="${size.percent}" aria-pressed="${size.percent === 100}">${size.label}</button>`,
            ).join("")}
          </div>
        </div>
      </section>

      <section class="card px-5 py-4">
        <h2 class="section-title">Status refresh</h2>
        <p class="mt-1 text-[12px] text-muted">How often the dashboard re-reads systemd state.</p>
        <div data-role="refresh-switch" class="mt-2 border-b border-line/60"></div>
        <div data-role="interval-row" class="flex items-center justify-between gap-6 py-3">
          <div class="min-w-0">
            <p class="text-[13px] font-medium text-ink">Refresh interval</p>
            <p class="mt-0.5 text-[12px] text-muted">Between 1 and 60 seconds.</p>
          </div>
          <div class="flex items-center gap-3">
            <input data-role="interval" type="range" min="1000" max="60000" step="500" class="w-32 accent-[var(--color-accent)]" aria-label="Refresh interval in milliseconds" />
            <span data-role="interval-value" class="w-12 text-right font-mono text-[12px] text-ink-soft">3.0s</span>
          </div>
        </div>
      </section>

      <section class="card px-5 py-4">
        <h2 class="section-title">Window &amp; notifications</h2>
        <p class="mt-1 text-[12px] text-muted">Closing the window never stops a service.</p>
        <div class="mt-2 divide-y divide-line/60">
          <div data-role="minimize-switch"></div>
          <div data-role="confirm-switch"></div>
          <div data-role="start-minimized-switch"></div>
          <div data-role="notifications-switch"></div>
        </div>
      </section>

      <section class="card px-5 py-4">
        <div class="flex items-center justify-between gap-3">
          <h2 class="section-title">PHP runtime</h2>
          <span data-role="php-badge" class="badge"><span class="dot"></span><span>detecting</span></span>
        </div>
        <p class="mt-1 text-[12px] text-muted">Websites without a PHP version of their own follow this runtime.</p>
        <div class="mt-3 flex flex-wrap items-center justify-between gap-6 py-2">
          <div class="min-w-0">
            <p class="text-[13px] font-medium text-ink">Global version</p>
            <p data-role="php-detail" class="mt-0.5 text-[12px] leading-relaxed text-muted">Reading the installed PHP runtimes…</p>
          </div>
          <div data-role="php-select" class="w-52 shrink-0"></div>
        </div>
        <ul data-role="php-notes" class="mt-1 grid gap-1 text-[11.5px] leading-relaxed text-muted"></ul>
        <button data-role="php-apply" class="btn mt-3" disabled>Apply to websites that follow it</button>
      </section>

      <section class="card px-5 py-4">
        <h2 class="section-title">Log viewer</h2>
        <p class="mt-1 text-[12px] text-muted">Default number of journal lines to request.</p>
        <div class="mt-3 flex items-center justify-between gap-6 py-2">
          <div class="min-w-0">
            <p class="text-[13px] font-medium text-ink">Line limit</p>
            <p class="mt-0.5 text-[12px] text-muted">Between 50 and 5000 lines.</p>
          </div>
          <div class="flex items-center gap-3">
            <input data-role="log-limit" type="range" min="50" max="5000" step="50" class="w-32 accent-[var(--color-accent)]" aria-label="Log line limit" />
            <span data-role="log-limit-value" class="w-12 text-right font-mono text-[12px] text-ink-soft">300</span>
          </div>
        </div>
      </section>

      <section class="card px-5 py-4">
        <div class="flex items-center justify-between gap-3">
          <h2 class="section-title">Security</h2>
          <span data-role="auth-badge" class="badge"><span class="dot"></span>Polkit</span>
        </div>
        <div data-role="auth" class="mt-3 text-[12px] leading-relaxed text-ink-soft"></div>
      </section>
    </div>

    <section class="card px-5 py-4">
      <h2 class="section-title">Application</h2>
      <dl data-role="info" class="mt-3 grid gap-x-6 gap-y-2 text-[12px] sm:grid-cols-2"></dl>
    </section>
  `;

  const refs = {
    filter: element.querySelector('[data-role="filter"]'),
    filterEmpty: element.querySelector('[data-role="filter-empty"]'),
    refreshSwitch: element.querySelector('[data-role="refresh-switch"]'),
    intervalRow: element.querySelector('[data-role="interval-row"]'),
    interval: element.querySelector('[data-role="interval"]'),
    intervalValue: element.querySelector('[data-role="interval-value"]'),
    minimizeSwitch: element.querySelector('[data-role="minimize-switch"]'),
    confirmSwitch: element.querySelector('[data-role="confirm-switch"]'),
    startMinimizedSwitch: element.querySelector('[data-role="start-minimized-switch"]'),
    notificationsSwitch: element.querySelector('[data-role="notifications-switch"]'),
    phpBadge: element.querySelector('[data-role="php-badge"]'),
    phpDetail: element.querySelector('[data-role="php-detail"]'),
    phpSelect: element.querySelector('[data-role="php-select"]'),
    phpNotes: element.querySelector('[data-role="php-notes"]'),
    phpApply: element.querySelector('[data-role="php-apply"]'),
    logLimit: element.querySelector('[data-role="log-limit"]'),
    logLimitValue: element.querySelector('[data-role="log-limit-value"]'),
    auth: element.querySelector('[data-role="auth"]'),
    authBadge: element.querySelector('[data-role="auth-badge"]'),
    info: element.querySelector('[data-role="info"]'),
  };

  let settings = getSettings();
  let saving = false;
  let php = null;
  let phpSelect = null;
  let applying = false;

  function apply(next) {
    settings = next;
    renderControls();
    if (phpSelect && phpSelect.getValue() !== (settings.phpVersion ?? "")) {
      phpSelect.setValue(settings.phpVersion ?? "");
    }
  }

  async function persist(patch) {
    if (saving) return;
    saving = true;
    try {
      const saved = await saveSettings(patch);
      apply(saved);
      toast({ tone: "success", title: "Settings saved", timeout: 1600 });
    } catch (error) {
      toastError(error, "Could not save settings");
      apply(getSettings());
    } finally {
      saving = false;
    }
  }

  /** Detect the PHP runtimes and (re)build the global version picker. */
  async function loadPhp() {
    try {
      php = await api.getPhpRuntimes();
    } catch (error) {
      refs.phpBadge.className = "badge state-failed";
      refs.phpBadge.lastElementChild.textContent = "unavailable";
      refs.phpDetail.textContent = `${error.message} — Apache keeps its built-in PHP handler.`;
      return;
    }

    const effective = (php.runtimes ?? []).find((runtime) => runtime.id === php.effectiveId);
    refs.phpBadge.className = `badge ${effective?.poolReady ? "state-active" : "state-inactive"}`;
    refs.phpBadge.lastElementChild.textContent = effective?.poolReady ? "fpm ready" : "no pool";
    refs.phpDetail.textContent = effective
      ? `Automatic resolves to ${effective.label} · ${effective.fpmSocket ?? "no socket"}`
      : "No PHP runtime was found; Apache keeps its built-in handler.";

    const options = [
      { value: "", label: `Automatic${effective ? ` (${effective.version})` : ""}` },
      ...(php.runtimes ?? []).map((runtime) => ({
        value: runtime.id,
        label: `${runtime.label}${runtime.poolReady ? "" : " · no pool"}`,
      })),
    ];
    if (phpSelect) phpSelect.unmount?.();
    phpSelect = select({
      options,
      value: settings.phpVersion ?? "",
      ariaLabel: "Global PHP version",
      align: "end",
      onChange: (value) => persist({ phpVersion: value || null }),
    });
    refs.phpSelect.replaceChildren(phpSelect.element);

    refs.phpNotes.replaceChildren();
    for (const note of php.notes ?? []) {
      const item = document.createElement("li");
      item.textContent = `• ${note}`;
      refs.phpNotes.append(item);
    }
    if (php.warning) {
      const item = document.createElement("li");
      item.className = "text-warn";
      item.textContent = `• ${php.warning}`;
      refs.phpNotes.append(item);
    }
    refs.phpApply.disabled = applying;
  }

  async function applyPhp() {
    if (applying) return;
    applying = true;
    refs.phpApply.disabled = true;
    refs.phpApply.textContent = "Applying…";
    try {
      const result = await api.applyGlobalPhpVersion();
      const done = result.updated?.length ?? 0;
      const failed = result.failed?.length ?? 0;
      toast({
        tone: failed ? "warn" : "success",
        title: failed
          ? `${done} updated, ${failed} failed`
          : `${done} website${done === 1 ? "" : "s"} updated`,
        message: failed ? result.failed.join(" · ") : null,
        timeout: failed ? 9000 : 3600,
      });
    } catch (error) {
      toastError(error, "Could not apply the PHP version");
    } finally {
      applying = false;
      refs.phpApply.textContent = "Apply to websites that follow it";
      refs.phpApply.disabled = false;
      await loadPhp();
    }
  }

  refs.filter.addEventListener("input", applyFilter);

  refs.phpApply.addEventListener("click", applyPhp);

  function renderControls() {
    element.querySelectorAll("[data-theme]").forEach((button) => {
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.theme === settings.theme),
      );
    });
    element.querySelectorAll("[data-text-size]").forEach((button) => {
      button.setAttribute(
        "aria-pressed",
        String(Number(button.dataset.textSize) === (settings.fontScalePercent ?? 100)),
      );
    });
    refs.interval.value = String(settings.refreshIntervalMs);
    refs.intervalValue.textContent = `${(settings.refreshIntervalMs / 1000).toFixed(1)}s`;
    refs.interval.disabled = !settings.autoRefresh;
    refs.intervalRow.style.opacity = settings.autoRefresh ? "1" : "0.55";
    refs.logLimit.value = String(settings.logLineLimit);
    refs.logLimitValue.textContent = String(settings.logLineLimit);
    applyFilter();
  }

  /**
   * Hide the cards that do not mention the search term.
   *
   * The text is read from the rendered card, so a new setting is searchable
   * without a second list to keep in sync.
   */
  function applyFilter() {
    const query = (refs.filter.value ?? "").trim().toLowerCase();
    const sections = [...element.querySelectorAll("section.card")];
    let visible = 0;
    for (const section of sections) {
      const matches = !query || section.textContent.toLowerCase().includes(query);
      section.hidden = !matches;
      if (matches) visible += 1;
    }
    if (query && visible === 0) {
      refs.filterEmpty.textContent = `No setting matches “${refs.filter.value.trim()}”.`;
      refs.filterEmpty.classList.remove("hidden");
    } else {
      refs.filterEmpty.textContent = "";
      refs.filterEmpty.classList.add("hidden");
    }
  }

  function buildSwitches() {
    refs.refreshSwitch.replaceChildren(
      switchRow({
        id: "set-auto-refresh",
        label: "Auto refresh status",
        description: "Poll systemd while the dashboard is open.",
        checked: settings.autoRefresh,
        onToggle: (value) => persist({ autoRefresh: value }),
      }),
    );
    refs.minimizeSwitch.replaceChildren(
      switchRow({
        id: "set-minimize",
        label: "Minimize to tray on close",
        description: "Closing the window keeps Servora running in the tray.",
        checked: settings.minimizeToTray,
        onToggle: (value) => persist({ minimizeToTray: value }),
      }),
    );
    refs.confirmSwitch.replaceChildren(
      switchRow({
        id: "set-confirm-close",
        label: "Ask before closing",
        description: "Prompt to quit or minimize to the tray instead.",
        checked: settings.confirmOnClose,
        onToggle: (value) => persist({ confirmOnClose: value }),
      }),
    );
    refs.startMinimizedSwitch.replaceChildren(
      switchRow({
        id: "set-start-minimized",
        label: "Start minimized",
        description: "Open Servora in the tray only.",
        checked: settings.startMinimized,
        onToggle: (value) => persist({ startMinimized: value }),
      }),
    );
    refs.notificationsSwitch.replaceChildren(
      switchRow({
        id: "set-notifications",
        label: "Desktop notifications",
        description: "Show a notification when a service changes state.",
        checked: settings.showNotifications,
        onToggle: (value) => persist({ showNotifications: value }),
      }),
    );
  }

  element.querySelectorAll("[data-theme]").forEach((button) => {
    button.addEventListener("click", () => persist({ theme: button.dataset.theme }));
  });

  element.querySelectorAll("[data-text-size]").forEach((button) => {
    button.addEventListener("click", () =>
      persist({ fontScalePercent: Number(button.dataset.textSize) }),
    );
  });

  refs.interval.addEventListener("change", () => {
    persist({ refreshIntervalMs: Number(refs.interval.value) });
  });
  refs.interval.addEventListener("input", () => {
    refs.intervalValue.textContent = `${(Number(refs.interval.value) / 1000).toFixed(1)}s`;
  });
  refs.logLimit.addEventListener("change", () => {
    persist({ logLineLimit: Number(refs.logLimit.value) });
  });
  refs.logLimit.addEventListener("input", () => {
    refs.logLimitValue.textContent = refs.logLimit.value;
  });

  async function loadInfo() {
    try {
      const [info, auth] = await Promise.all([
        api.getAppInfo(),
        api.getAuthorizationInfo(),
      ]);
      refs.authBadge.className = "badge state-active";
      refs.authBadge.innerHTML = `<span class="dot"></span>${escapeHtml(auth.mechanism)}`;
      refs.auth.innerHTML = `
        <p class="text-ink">${icons.shield(14)} <span class="ml-1">Polkit action <code class="font-mono text-[11.5px] text-accent">${escapeHtml(auth.actionId)}</code></span></p>
        <ul class="mt-2 space-y-1 text-muted">
          ${auth.notes.map((note) => `<li class="flex gap-2"><span class="text-muted">•</span><span>${escapeHtml(note)}</span></li>`).join("")}
        </ul>
        ${auth.runsAsRoot ? `<p class="mt-2 text-err">Servora is running as root. Start it as your desktop user instead.</p>` : ""}
      `;

      const rows = [
        ["Version", info.version],
        ["Identifier", info.identifier],
        ["License", info.license],
        ["Managed units", info.managedUnits.join(", ")],
        ["Configuration", info.configPath],
        ["Application log", info.logPath],
      ];
      refs.info.innerHTML = rows
        .map(
          ([label, value]) => `
        <div class="flex flex-col gap-0.5">
          <dt class="text-muted">${escapeHtml(label)}</dt>
          <dd class="break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(value)}</dd>
        </div>`,
        )
        .join("");
    } catch (error) {
      refs.auth.innerHTML = `<p class="text-err">${escapeHtml(error.message)}</p>`;
    }
  }

  buildSwitches();
  renderControls();

  return {
    element,
    refresh() {
      loadInfo();
      loadPhp();
    },
    commands: () => [
      {
        label: "Focus the settings search",
        group: "Settings",
        icon: icons.search,
        run: () => refs.filter.focus(),
      },
      {
        label: "Reload the PHP runtime list",
        group: "Settings",
        icon: icons.refresh,
        run: () => loadPhp(),
      },
    ],
    mount() {
      loadInfo();
      loadPhp();
      const unsubscribe = subscribe((next) => {
        apply(next.settings);
        buildSwitches();
      });
      element._unsubscribeSettings = unsubscribe;
    },
    unmount() {
      element._unsubscribeSettings?.();
      element._unsubscribeSettings = null;
    },
  };
}
