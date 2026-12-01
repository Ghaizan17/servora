/**
 * Dashboard — the primary screen.
 *
 * Shows the three managed services with live systemd state, single-service
 * controls, batch controls and a rolling "last update" indicator. Status is
 * polled on a configurable interval; requests never overlap.
 */
import { api, onBatchProgress, onTrayRefresh, ServoraError } from "../lib/ipc.js";
import {
  clockTime,
  duration,
  escapeHtml,
  isRunning,
  isTransitioning,
  relativeTime,
  stateClass,
  stateLabel,
} from "../lib/format.js";
import { icons } from "../lib/icons.js";
import { getSettings, subscribe } from "../lib/store.js";
import { inlineSpinner, placeholder } from "../components/ui.js";
import { notify, toast, toastError } from "../components/toast.js";
import { skeletonRows } from "../components/skeleton.js";

const CARD_ORDER = ["httpd", "php-fpm", "mariadb"];

class ServiceCard {
  constructor(service) {
    this.service = service;
    this.status = null;
    this.busy = false;
    this.element = document.createElement("article");
    this.element.className = "service-card relative flex flex-col gap-3 p-4 transition-colors";
    this.element.dataset.service = service.id;
    this.element.dataset.state = "unknown";
    this.element.innerHTML = `
      <header class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 class="truncate text-[13.5px] font-medium text-ink" title="${escapeHtml(service.name)}">${escapeHtml(service.name)}</h3>
          <p class="truncate font-mono text-[11px] text-muted">${escapeHtml(service.unit)}</p>
        </div>
        <span data-role="badge" class="badge state-inactive">
          <span class="dot"></span><span data-role="state">Unknown</span>
        </span>
      </header>

      <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-[11.5px]">
        <dt class="text-muted">Sub-state</dt>
        <dd data-role="substate" class="truncate font-mono text-ink-soft">—</dd>
        <dt class="text-muted">Unit file</dt>
        <dd data-role="unitfile" class="truncate font-mono text-ink-soft">—</dd>
      </dl>

      <p data-role="notice" class="hidden border-l-2 border-err/60 py-0.5 pl-2.5 text-[12px] leading-snug text-err"></p>

      <footer class="mt-auto flex items-center gap-2 pt-1">
        <button data-action="toggle" class="btn flex-1" aria-pressed="false">
          <span data-role="toggle-icon">${icons.power(14)}</span>
          <span data-role="toggle-label">Turn on</span>
        </button>
        <button data-action="restart" class="btn btn-ghost px-2" title="Restart ${escapeHtml(service.name)}" aria-label="Restart ${escapeHtml(service.name)}">
          ${icons.restart(14)}
        </button>
      </footer>
      <div data-role="overlay" class="pointer-events-none absolute inset-0 hidden items-center justify-center rounded-[var(--radius-card)] bg-app/50 backdrop-blur-[1px]"></div>
    `;

    this.refs = {
      badge: this.element.querySelector('[data-role="badge"]'),
      state: this.element.querySelector('[data-role="state"]'),
      substate: this.element.querySelector('[data-role="substate"]'),
      unitfile: this.element.querySelector('[data-role="unitfile"]'),
      notice: this.element.querySelector('[data-role="notice"]'),
      toggle: this.element.querySelector('[data-action="toggle"]'),
      toggleLabel: this.element.querySelector('[data-role="toggle-label"]'),
      toggleIcon: this.element.querySelector('[data-role="toggle-icon"]'),
      restart: this.element.querySelector('[data-action="restart"]'),
      overlay: this.element.querySelector('[data-role="overlay"]'),
    };
  }

  setHandlers({ onToggle, onRestart }) {
    this.refs.toggle.addEventListener("click", () => onToggle(this.service.id));
    this.refs.restart.addEventListener("click", () => onRestart(this.service.id));
  }

  update(status) {
    this.status = status;
    const state = status?.state ?? "unknown";
    this.refs.badge.className = `badge ${stateClass(state)}`;
    this.refs.state.textContent = stateLabel(state);
    this.refs.substate.textContent = status?.subState || "—";
    this.refs.unitfile.textContent = status?.unitFileState || "—";

    const running = isRunning(state);
    this.refs.toggleLabel.textContent = running ? "Turn off" : "Turn on";
    this.refs.toggleIcon.innerHTML = running ? icons.stop(14) : icons.power(14);
    this.element.dataset.state = state;
    this.refs.toggle.setAttribute("aria-pressed", String(running));
    this.refs.toggle.setAttribute(
      "aria-label",
      running ? `Stop ${this.service.name}` : `Start ${this.service.name}`,
    );

    if (status && status.installed === false) {
      this.showNotice(
        `${this.service.unit} is not installed. Install the package to manage it.`,
      );
    } else if (state === "failed") {
      this.showNotice(
        "The unit is in a failed state. Restart it, then check the Logs page.",
      );
    } else if (status?.masked) {
      this.showNotice("The unit is masked, so systemd refuses to start it.");
    } else {
      this.hideNotice();
    }

    this.setBusy(this.busy || isTransitioning(state));
  }

  showNotice(text) {
    this.refs.notice.textContent = text;
    this.refs.notice.classList.remove("hidden");
  }

  hideNotice() {
    this.refs.notice.classList.add("hidden");
  }

  /** Disable actions when the backend cannot reach systemd at all. */
  setAvailable(available, reason) {
    this.available = available;
    const blocked = !available;
    this.refs.toggle.disabled = blocked || this.busy;
    this.refs.restart.disabled = blocked || this.busy;
    this.refs.toggle.title = blocked ? reason : "";
    this.refs.restart.title = blocked ? reason : `Restart ${this.service.name}`;
  }

  setBusy(busy) {
    this.busy = busy;
    const blocked = this.available === false;
    this.refs.toggle.disabled = busy || blocked;
    this.refs.restart.disabled = busy || blocked;
    this.refs.overlay.classList.toggle("hidden", !busy);
    this.refs.overlay.classList.toggle("flex", busy);
    this.refs.overlay.innerHTML = busy
      ? `<span class="flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-1.5 text-[11.5px] font-medium text-ink-soft">${inlineSpinner(13)} working — authenticate if prompted</span>`
      : "";
  }
}

export function Dashboard() {
  const element = document.createElement("div");
  element.className = "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto";
  element.innerHTML = `
    <section class="card flex flex-wrap items-center justify-between gap-4 px-5 py-4">
      <div class="flex items-center gap-4">
        <span data-role="overall-dot" class="grid h-11 w-11 place-items-center rounded-[var(--radius-inner)] border border-line bg-panel-soft text-muted">
          ${icons.shield(20)}
        </span>
        <div>
          <h2 data-role="overall" class="text-[15px] font-medium text-ink">Checking services…</h2>
          <p class="mt-0.5 text-[12px] text-muted">
            <span data-role="updated">never</span>
            <span class="text-muted"> · </span>
            <span data-role="autorefresh">auto refresh</span>
          </p>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button data-batch="start" class="btn btn-primary">${icons.play(14)}<span>Start all</span></button>
        <button data-batch="stop" class="btn">${icons.stop(14)}<span>Stop all</span></button>
        <button data-batch="restart" class="btn">${icons.restart(14)}<span>Restart all</span></button>
        <button data-role="refresh" class="btn btn-ghost px-2" title="Refresh now" aria-label="Refresh now">${icons.refresh(14)}</button>
      </div>
    </section>

    <section data-role="degraded" class="hidden"></section>

    <section data-role="batch-progress" class="hidden card-quiet px-4 py-3"></section>

    <section class="card px-4 py-3">
      <div class="flex items-center justify-between gap-3">
        <h2 class="section-title">Resources</h2>
        <span data-role="host" class="truncate font-mono text-[11px] text-muted"></span>
      </div>
      <div data-role="resources" class="mt-2.5 grid gap-x-6 gap-y-3 min-[700px]:grid-cols-3">
        ${Array.from({ length: 3 }, () => `<div class="grid gap-1.5"><span class="skeleton block" style="height:8px;width:42%"></span><span class="skeleton block" style="height:14px;width:64%"></span><span class="skeleton block" style="height:4px;width:100%"></span></div>`).join("")}
      </div>
    </section>

    <section data-role="cards" class="grid items-start gap-4 min-[920px]:grid-cols-2 min-[1240px]:grid-cols-3"></section>

    <div class="grid gap-4 min-[1080px]:grid-cols-[1.15fr_1fr]">
      <section class="card flex flex-col px-4 py-3">
        <div class="flex items-center justify-between gap-3">
          <h2 class="section-title">Websites</h2>
          <button data-role="websites-more" class="btn btn-sm btn-ghost text-muted">${icons.external(14)} Open</button>
        </div>
        <div data-role="websites" class="mt-2">${skeletonRows(3)}</div>
      </section>

      <section class="card flex flex-col px-4 py-3">
        <div class="flex items-center justify-between gap-3">
          <h2 class="section-title">Recent activity</h2>
          <span data-role="activity-count" class="badge">—</span>
        </div>
        <div data-role="activity" class="mt-2">${skeletonRows(3, { leading: false })}</div>
      </section>
    </div>

    <p class="max-w-[70ch] px-1 pb-1 text-[12px] leading-relaxed text-muted">
      Service actions are sent to systemd over the system bus and authorized by Polkit.
      Servora never runs as root and never stores a password. Resource figures are read
      from <code class="font-mono">/proc</code> as your user.
    </p>
  `;

  const refs = {
    overall: element.querySelector('[data-role="overall"]'),
    overallDot: element.querySelector('[data-role="overall-dot"]'),
    updated: element.querySelector('[data-role="updated"]'),
    autorefresh: element.querySelector('[data-role="autorefresh"]'),
    refresh: element.querySelector('[data-role="refresh"]'),
    degraded: element.querySelector('[data-role="degraded"]'),
    progress: element.querySelector('[data-role="batch-progress"]'),
    cards: element.querySelector('[data-role="cards"]'),
    resources: element.querySelector('[data-role="resources"]'),
    host: element.querySelector('[data-role="host"]'),
    websites: element.querySelector('[data-role="websites"]'),
    websitesMore: element.querySelector('[data-role="websites-more"]'),
    activity: element.querySelector('[data-role="activity"]'),
    activityCount: element.querySelector('[data-role="activity-count"]'),
  };

  const cards = new Map();
  for (const id of CARD_ORDER) {
    const meta = {
      id,
      name:
        id === "httpd" ? "Apache HTTP Server" : id === "php-fpm" ? "PHP-FPM" : "MariaDB",
      unit: `${id}.service`,
    };
    const card = new ServiceCard(meta);
    card.setHandlers({
      onToggle: (service) => toggleService(service),
      onRestart: (service) => restartService(service),
    });
    cards.set(id, card);
    refs.cards.appendChild(card.element);
  }

  let polling = null;
  let batchRunning = false;
  let tick = null;
  let lastObserved = null;
  let pollTimer = null;
  const progressState = new Map();

  // ------------------------------------------------------- host + site cards

  /** KiB as GiB with one decimal, the unit `free -h` would show. */
  function gib(kilobytes) {
    if (!kilobytes) return "0";
    return (kilobytes / 1024 / 1024).toFixed(1);
  }

  function uptimeLabel(seconds) {
    if (!seconds) return "—";
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m`;
    return `${seconds}s`;
  }

  /** KiB as MiB without decimals: a process footprint is read in MiB. */
  function mib(kilobytes) {
    return String(Math.round(kilobytes / 1024));
  }

  /** How much of the machine one process takes, e.g. `1.1% of 15.6 GiB`. */
  function shareOf(part, total) {
    if (!part || !total) return "—";
    const percent = (part / total) * 100;
    const shown = percent >= 10 ? percent.toFixed(0) : percent.toFixed(1);
    return `${shown}% of ${gib(total)} GiB`;
  }

  function usageTone(percent) {
    return percent >= 90 ? "danger" : "ok";
  }

  function resourceBlock({ label, value, hint, percent, title }) {
    const meter =
      percent === undefined
        ? ""
        : `<span class="meter"><span class="meter-fill" data-tone="${usageTone(percent)}" style="width:${Math.min(100, Math.max(2, Math.round(percent)))}%"></span></span>`;
    return `
      <div class="grid gap-1.5" title="${escapeHtml(title ?? hint)}">
        <span class="stat-label">${escapeHtml(label)}</span>
        <span class="stat-value">${escapeHtml(value)}</span>
        ${meter}
        <span class="stat-hint truncate">${escapeHtml(hint)}</span>
      </div>`;
  }

  async function loadResources() {
    try {
      const host = await api.getSystemResources();
      refs.host.textContent = [host.fedoraRelease, host.kernel ? `kernel ${host.kernel}` : null]
        .filter(Boolean)
        .join(" · ");
      refs.resources.innerHTML = [
        resourceBlock({
          label: "CPU load",
          value: Number(host.load1 ?? 0).toFixed(2),
          hint: `${host.cpuCount} cores · 5m ${Number(host.load5 ?? 0).toFixed(2)} · 15m ${Number(host.load15 ?? 0).toFixed(2)}`,
          percent: host.loadPercent,
        }),
        resourceBlock({
          label: "Servora memory",
          value: host.selfMemoryKb ? `${mib(host.selfMemoryKb)} MiB` : "—",
          hint: shareOf(host.selfMemoryKb, host.memoryTotalKb),
          percent: host.memoryTotalKb
            ? (host.selfMemoryKb / host.memoryTotalKb) * 100
            : undefined,
        }),
        resourceBlock({
          label: "Servora uptime",
          value: uptimeLabel(host.selfUptimeSeconds),
          hint: "since Servora started",
        }),
      ].join("");
    } catch (error) {
      refs.host.textContent = "unavailable";
      refs.resources.innerHTML = `<p class="text-[12px] leading-relaxed text-muted">Resources could not be read: ${escapeHtml(error.message)}</p>`;
    }
  }

  async function loadWebsites() {
    try {
      const sites = await api.getWebsites();
      const total = sites.length;
      const live = sites.filter((site) => site.state === "live").length;
      const issues = total - live;
      refs.websites.innerHTML = `
        <div class="flex items-baseline gap-8">
          <div>
            <span class="stat-label">Total</span>
            <span class="stat-value">${total}</span>
          </div>
          <div>
            <span class="stat-label">Live</span>
            <span class="stat-value">${live}</span>
          </div>
          <div>
            <span class="stat-label">Issues</span>
            <span class="stat-value ${issues ? "text-warn" : ""}">${issues}</span>
          </div>
        </div>
        ${
          issues
            ? `<ul class="mt-2 grid gap-1 text-[12px]">
                ${sites
                  .filter((site) => site.state !== "live")
                  .slice(0, 3)
                  .map(
                    (site) =>
                      `<li class="flex items-center gap-2">
                        <span class="text-warn">${icons.alert(14)}</span>
                        <span class="min-w-0 flex-1 truncate text-ink-soft">${escapeHtml(site.name)}</span>
                        <span class="shrink-0 text-[11px] text-muted">${escapeHtml(site.state)}</span>
                      </li>`,
                  )
                  .join("")}
              </ul>`
            : `<p class="mt-2 text-[12px] text-muted">${total ? "Every website is served correctly." : "No websites yet. Create one from the Websites page."}</p>`
        }`;
    } catch (error) {
      refs.websites.innerHTML = `<p class="text-[12px] text-muted">Website statistics are unavailable: ${escapeHtml(error.message)}</p>`;
    }
  }

  async function loadActivity() {
    try {
      const history = await api.getWebsiteHistory();
      const entries = [...history].sort((a, b) => (b.atMs ?? 0) - (a.atMs ?? 0)).slice(0, 5);
      refs.activityCount.textContent = `${history.length}`;
      refs.activityCount.className = `badge ${history.length ? "" : "state-inactive"}`;
      if (entries.length === 0) {
        refs.activity.innerHTML = `<p class="text-[12px] text-muted">Nothing recorded yet. Creating, editing or removing a website is logged here.</p>`;
        return;
      }
      refs.activity.innerHTML = `<ul class="grid gap-1.5 text-[12px]">
        ${entries
          .map(
            (entry) => `<li class="flex items-center gap-2">
              <span class="${entry.success ? "text-ok" : "text-err"}">${entry.success ? icons.check(14) : icons.alert(14)}</span>
              <span class="min-w-0 flex-1 truncate">
                <span class="font-medium text-ink-soft">${escapeHtml(entry.operation)}</span>
                <span class="text-muted"> ${escapeHtml(entry.website ?? entry.summary ?? "")}</span>
              </span>
              <span class="shrink-0 text-[11px] text-muted">${relativeTime(entry.atMs)}</span>
            </li>`,
          )
          .join("")}
      </ul>`;
    } catch (error) {
      refs.activityCount.textContent = "—";
      refs.activity.innerHTML = `<p class="text-[12px] text-muted">Activity is unavailable: ${escapeHtml(error.message)}</p>`;
    }
  }

  function setUpdatedAt(epochMs) {
    lastObserved = epochMs;
    refs.updated.textContent = `Updated ${clockTime(epochMs)} (${relativeTime(epochMs)})`;
  }

  let offline = null; // unknown until the first status response

  function setOffline(value) {
    const reason = "systemd is unavailable, so no action can run";
    const next = Boolean(value);
    if (offline === next) return;
    offline = next;
    element.querySelectorAll("[data-batch]").forEach((button) => {
      button.disabled = next || batchRunning;
      button.title = next ? reason : "";
    });
    for (const card of cards.values()) card.setAvailable(!next, reason);
  }

  function renderOverall(response) {
    const services = response?.services ?? [];
    const running = services.filter((s) => isRunning(s.state)).length;
    const total = services.length || 3;
    const allRunning = running === total;

    refs.overall.textContent = allRunning
      ? "All services running"
      : running === 0
        ? "All services stopped"
        : `${running} of ${total} services running`;
    refs.overallDot.className = `grid h-11 w-11 place-items-center rounded-[var(--radius-inner)] border bg-panel-soft ${allRunning ? "border-ok/40 text-ok" : running > 0 ? "border-warn/40 text-warn" : "border-line text-muted"}`;
    setUpdatedAt(response?.observedAtMs ?? Date.now());
  }

  function renderDegraded(error) {
    if (!error) {
      refs.degraded.className = "hidden";
      refs.degraded.innerHTML = "";
      return;
    }
    refs.degraded.className = "card border-err/40 px-4 py-3";
    refs.degraded.replaceChildren(
      placeholder({
        icon: icons.alert(20),
        tone: "error",
        title: "systemd is not reachable",
        message: error.message + (error.hint ? ` — ${error.hint}` : ""),
      }),
    );
  }

  async function refreshStatus({ silent = false } = {}) {
    if (polling) return polling;
    polling = (async () => {
      try {
        const response = await api.getServicesStatus();
        for (const status of response.services) {
          cards.get(status.id)?.update(status);
        }
        renderOverall(response);
        renderDegraded(response.error);
        setOffline(response.systemdAvailable === false || Boolean(response.error));
        if (!silent && response.error) {
          toastError(new ServoraError(response.error), "Status unavailable");
        }
      } catch (error) {
        setOffline(true);
        renderDegraded({
          message: error.message,
          hint: error.hint,
        });
        if (!silent) toastError(error, "Could not read service status");
      } finally {
        polling = null;
      }
    })();
    return polling;
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    const settings = getSettings();
    refs.autorefresh.textContent = settings.autoRefresh
      ? `auto refresh every ${(settings.refreshIntervalMs / 1000).toFixed(settings.refreshIntervalMs % 1000 ? 1 : 0)}s`
      : "auto refresh off";
    if (!settings.autoRefresh) return;
    pollTimer = window.setInterval(() => {
      if (document.hidden) return;
      refreshStatus({ silent: true });
      loadResources();
    }, settings.refreshIntervalMs);
  }

  function stopAutoRefresh() {
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = null;
  }

  async function performOperation(label, runner, serviceName) {
    try {
      const result = await runner();
      toast({
        tone: "success",
        title: `${serviceName} ${result.operation === "stop" ? "stopped" : result.operation === "restart" ? "restarted" : "started"}`,
        message: `${duration(result.durationMs)} · state: ${stateLabel(result.status?.state)}`,
        timeout: 4000,
      });
      const settings = getSettings();
      if (settings.showNotifications) {
        notify({
          title: "Servora",
          body: `${serviceName} ${result.operation}ed successfully`,
        });
      }
      cards.get(result.service)?.update(result.status);
      await refreshStatus({ silent: true });
    } catch (error) {
      toastError(error, `${label} failed`);
      await refreshStatus({ silent: true });
    }
  }

  async function toggleService(id) {
    const card = cards.get(id);
    if (!card || card.busy || batchRunning || offline) return;
    const running = isRunning(card.status?.state);
    card.setBusy(true);
    const name = card.service.name;
    await performOperation(running ? "Stop" : "Start", () => {
      return running ? api.stopService(id) : api.startService(id);
    }, name);
    card.setBusy(false);
  }

  async function restartService(id) {
    const card = cards.get(id);
    if (!card || card.busy || batchRunning || offline) return;
    card.setBusy(true);
    await performOperation("Restart", () => api.restartService(id), card.service.name);
    card.setBusy(false);
  }

  function setBatchUi(running) {
    batchRunning = running;
    element
      .querySelectorAll("[data-batch]")
      .forEach((button) => (button.disabled = running || offline));
    if (!running) {
      window.setTimeout(() => {
        refs.progress.className = "hidden";
        refs.progress.innerHTML = "";
      }, 2500);
    }
  }

  function renderProgress(payload) {
    const { operation, completed, total } = payload;
    if (payload.result) progressState.set(payload.result.service, payload.result);
    refs.progress.className = "card-quiet px-4 py-3";
    const dots = CARD_ORDER.map((id) => {
      const result = progressState.get(id);
      const tone = !result
        ? "state-inactive"
        : result.success
          ? "state-active"
          : "state-failed";
      return `<span class="badge ${tone}"><span class="dot"></span>${id}</span>`;
    }).join(" ");
    const percent = total > 0 ? Math.round((Number(completed) / Number(total)) * 100) : 0;
    refs.progress.innerHTML = `
      <div class="grid gap-2">
        <div class="flex flex-wrap items-center justify-between gap-3 text-[12px]">
          <span class="flex items-center gap-2 font-medium text-ink-soft">
            ${inlineSpinner(13)} ${escapeHtml(operation)} all — ${completed}/${total}
          </span>
          <span class="flex flex-wrap items-center gap-1.5">${dots}</span>
        </div>
        <div class="progress-track h-1.5" role="progressbar" aria-label="${escapeHtml(operation)} all services" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${completed}">
          <div class="progress-bar" style="width:${percent}%"></div>
        </div>
      </div>
    `;
  }

  async function runBatch(operation) {
    if (batchRunning) return;
    setBatchUi(true);
    progressState.clear();
    cards.forEach((card) => card.setBusy(true));
    refs.progress.className = "card-quiet px-4 py-3";
    refs.progress.innerHTML = `
      <div class="grid gap-2">
        <div class="flex items-center gap-2 text-[12px] text-ink-soft">${inlineSpinner(13)} ${escapeHtml(operation)} all — starting…</div>
        <div class="progress-track h-1.5" role="progressbar" aria-label="${escapeHtml(operation)} all services" aria-valuemin="0" aria-valuemax="${CARD_ORDER.length}" aria-valuenow="0">
          <div class="progress-bar" style="width:0%"></div>
        </div>
      </div>`;

    try {
      const result =
        operation === "start"
          ? await api.startAll()
          : operation === "stop"
            ? await api.stopAll()
            : await api.restartAll();

      const failed = result.results.filter((r) => !r.success);
      if (result.allSucceeded) {
        toast({
          tone: "success",
          title: `${operation[0].toUpperCase()}${operation.slice(1)} All complete`,
          message: result.succeeded + " services updated successfully",
        });
      } else {
        toast({
          tone: "warn",
          title: `${operation} all finished with problems`,
          message: failed
            .map((r) => `${r.name}: ${r.error?.message ?? "unknown error"}`)
            .join(" · "),
          timeout: 9000,
        });
      }
      const settings = getSettings();
      if (settings.showNotifications) {
        notify({
          title: `Servora — ${operation} all`,
          body: `${result.succeeded} of ${result.results.length} services updated`,
        });
      }
    } catch (error) {
      toastError(error, `Could not ${operation} all services`);
    } finally {
      await refreshStatus({ silent: true });
      cards.forEach((card) => card.setBusy(false));
      setBatchUi(false);
    }
  }

  refs.refresh.addEventListener("click", () => {
    refreshStatus();
    loadResources();
    loadWebsites();
    loadActivity();
  });
  refs.websitesMore.addEventListener("click", () => {
    location.hash = "websites";
  });
  element.querySelectorAll("[data-batch]").forEach((button) => {
    button.addEventListener("click", () => runBatch(button.dataset.batch));
  });

  const unsubscribers = [];

  return {
    element,
    /** Re-read everything the dashboard shows. */
    refresh() {
      refreshStatus();
      loadResources();
      loadWebsites();
      loadActivity();
    },
    /** Palette entries for this page's own controls. */
    commands() {
      return [
        { label: "Start all services", group: "Services", icon: icons.play, run: () => runBatch("start") },
        { label: "Restart all services", group: "Services", icon: icons.restart, run: () => runBatch("restart") },
        { label: "Stop all services", group: "Services", icon: icons.stop, run: () => runBatch("stop") },
        {
          label: "Open the Diagnostics page",
          group: "Services",
          icon: icons.stethoscope,
          run: () => {
            location.hash = "diagnostics";
          },
        },
      ];
    },
    mount() {
      startAutoRefresh();
      refreshStatus();
      loadResources();
      loadWebsites();
      loadActivity();
      unsubscribers.push(subscribe(() => startAutoRefresh()));
      unsubscribers.push(onBatchProgress(renderProgress));
      unsubscribers.push(onTrayRefresh(() => refreshStatus({ silent: true })));
      tick = window.setInterval(() => {
        if (lastObserved) setUpdatedAt(lastObserved);
      }, 1000);
    },
    unmount() {
      stopAutoRefresh();
      if (tick) window.clearInterval(tick);
      tick = null;
      unsubscribers.forEach((dispose) => dispose());
      unsubscribers.length = 0;
    },
  };
}
