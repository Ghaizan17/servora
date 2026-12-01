/**
 * Diagnostics — health checks plus the first-run environment matrix.
 *
 * Nothing on this page changes the system except the explicit "Reload Apache"
 * action, which goes through the helper and Polkit like every other write.
 */

import { api, onPlanProgress, ServoraError } from "../lib/ipc.js";
import { icons } from "../lib/icons.js";
import { escapeHtml } from "../lib/format.js";
import { inlineSpinner, placeholder } from "../components/ui.js";
import { copyToClipboard, openPhpInstallDialog } from "../components/phpInstall.js";
import { toast, toastError } from "../components/toast.js";

const STATUS_STYLE = {
  passed: { className: "state-active", icon: icons.check, label: "Passed" },
  warning: { className: "state-pending", icon: icons.alert, label: "Warning" },
  failed: { className: "state-failed", icon: icons.alert, label: "Failed" },
  notApplicable: { className: "state-inactive", icon: icons.info, label: "Not applicable" },
};

/** Which group a check belongs to, decided from its stable id. */
function checkGroup(id) {
  const value = String(id ?? "");
  if (value.startsWith("apache")) return "Apache";
  if (value.startsWith("php")) return "PHP";
  if (value.startsWith("mariadb")) return "Database";
  if (value.startsWith("selinux")) return "Security";
  if (value.startsWith("helper") || value.startsWith("polkit")) return "Privileges";
  if (value.startsWith("hosts")) return "Hosts file";
  return "System";
}

/** Short "what to do next" line shown only while a check is not passing. */
const CHECK_GUIDANCE = {
  "apache-installed": "Install Apache, then reload this page so the remaining checks can run.",
  "apache-running": "Start the unit from the Dashboard (Polkit will ask), then check Logs if it fails again.",
  "apache-config": "Fix the reported line in /etc/httpd/conf.d and reload Apache from the Dashboard.",
  "php-installed": "Install a PHP runtime from the PHP page; the distribution package is the simplest choice.",
  "php-fpm": "Start the pool from the PHP page so Apache has a FastCGI socket to proxy to.",
  "php-extensions": "Install the missing extensions; a framework page answers HTTP 500 without them.",
  mariadb: "Start MariaDB from the Dashboard and check the Logs page for the first error in the journal.",
  selinux: "Servora never disables SELinux: restore the file contexts from the Websites page instead.",
  helper: "Use “Update helper” on the PHP page to copy the helper that ships with this build.",
  "hosts-file": "Check that /etc/hosts is readable and that the Servora block markers are intact.",
};

export function Diagnostics() {
  const element = document.createElement("div");
  element.className = "flex min-h-0 flex-1 flex-col gap-4";

  /** Progress strip of the install that is running, if any. */
  let activeProgress = null;
  const stopProgress = onPlanProgress((event) => activeProgress?.apply(event));

  element.innerHTML = `
    <div class="flex flex-wrap items-center gap-2">
      <div class="segmented" role="group" aria-label="Diagnostics view">
        <button data-view="checks" aria-pressed="true">Health checks</button>
        <button data-view="environment" aria-pressed="false">Environment</button>
      </div>
      <div class="ml-auto flex flex-wrap items-center gap-2">
        <button data-role="validate" class="btn">${icons.shield(14)} Validate Apache</button>
        <button data-role="reload" class="btn">${icons.restart(14)} Reload Apache</button>
        <button data-role="refresh" class="btn btn-primary">${icons.refresh(14)} Re-run checks</button>
      </div>
    </div>
    <div data-role="host" class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-muted"></div>
    <div data-role="body" class="scroll-area min-h-0 flex-1"></div>
  `;

  const body = element.querySelector('[data-role="body"]');
  const host = element.querySelector('[data-role="host"]');
  const refreshButton = element.querySelector('[data-role="refresh"]');
  const validateButton = element.querySelector('[data-role="validate"]');
  const reloadButton = element.querySelector('[data-role="reload"]');

  let view = "checks";
  let report = null;
  let environment = null;
  let busy = false;
  // Install recipes for the PHP checks, fetched once with the first reload.
  let phpHints = [];

  /** Checks whose failure means "install PHP". */
  const isPhpCheck = (id) => typeof id === "string" && id.startsWith("php");

  function statusBadge(status) {
    const style = STATUS_STYLE[status] ?? STATUS_STYLE.notApplicable;
    return `<span class="badge ${style.className}"><span class="dot"></span>${style.label}</span>`;
  }

  function renderHost(info) {
    if (!info) return;
    host.innerHTML = `
      ${info.fedoraVersion ? `<span>Fedora ${escapeHtml(info.fedoraVersion)}</span>` : "<span>Fedora (version unknown)</span>"}
      <span class="font-mono">${escapeHtml(info.architecture)}</span>
      ${info.kernel ? `<span class="font-mono">${escapeHtml(info.kernel)}</span>` : ""}
      <span>SELinux: <span class="${info.selinux === "Enforcing" ? "text-ok" : "text-warn"}">${escapeHtml(info.selinux)}</span></span>
      <span class="truncate">${escapeHtml(info.user)}@${escapeHtml(info.home)}</span>
    `;
  }

  function renderChecks() {
    body.innerHTML = "";
    if (!report) {
      body.innerHTML = `<div class="flex items-center justify-center gap-2 py-16 text-[12.5px] text-muted">${inlineSpinner(16)} Running checks…</div>`;
      return;
    }

    const { summary, checks } = report;
    const banner = document.createElement("div");
    const tone =
      summary.failed > 0 ? "err" : summary.warnings > 0 ? "warn" : "ok";
    const toneClasses = {
      err: "border-err/40 bg-err/10 text-err",
      warn: "border-warn/40 bg-warn/10 text-warn",
      ok: "border-ok/40 bg-ok/10 text-ok",
    };
    banner.className = `mb-4 flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border px-4 py-3 text-[12.5px] ${toneClasses[tone]}`;
    banner.innerHTML = `
      <span class="font-medium">${
        summary.failed > 0
          ? `${summary.failed} check${summary.failed === 1 ? "" : "s"} failed`
          : summary.warnings > 0
            ? `${summary.warnings} warning${summary.warnings === 1 ? "" : "s"}`
            : "Everything looks healthy"
      }</span>
      <span class="text-muted">${summary.passed} passed · ${summary.warnings} warning${summary.warnings === 1 ? "" : "s"} · ${summary.failed} failed</span>
      <button data-role="copy" class="btn btn-ghost ml-auto">${icons.copy(14)} Copy report</button>
    `;
    body.append(banner);
    banner.querySelector('[data-role="copy"]').addEventListener("click", copyReport);

    const list = document.createElement("div");
    list.className = "grid gap-4";

    // Checks are grouped by area so a failure is read in context instead of as
    // one long list; the order of the groups follows the stack Servora uses.
    const groups = new Map();
    for (const check of checks) {
      const name = checkGroup(check.id);
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(check);
    }

    for (const [name, group] of groups) {
      const failed = group.filter((check) => check.status === "failed").length;
      const warned = group.filter((check) => check.status === "warning").length;
      const section = document.createElement("section");
      section.className = "card overflow-hidden";
      section.innerHTML = `
        <header class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
          <h2 class="section-title">${escapeHtml(name)}</h2>
          <span class="text-[11px] text-muted">${group.length} check${group.length === 1 ? "" : "s"}</span>
          <span class="ml-auto flex items-center gap-3">
            ${failed ? `<span class="badge state-failed"><span class="dot"></span>${failed} failed</span>` : ""}
            ${!failed && warned ? `<span class="badge state-pending"><span class="dot"></span>${warned} warning</span>` : ""}
          </span>
        </header>
        <div class="divide-y divide-line/60" data-role="group"></div>`;
      const rows = section.querySelector('[data-role="group"]');

      for (const check of group) {
        const row = document.createElement("article");
        row.className = "px-4 py-3";
        row.innerHTML = `
          <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h3 class="text-[13px] font-medium text-ink">${escapeHtml(check.label)}</h3>
            ${statusBadge(check.status)}
          </div>
          <p class="mt-0.5 text-[12px] leading-relaxed text-ink-soft">${escapeHtml(check.detail)}</p>
          ${
            check.remediation
              ? `<div class="mt-1.5 flex items-center gap-1.5">
                   <code class="min-w-0 flex-1 truncate font-mono text-[11.5px] leading-relaxed text-muted" title="${escapeHtml(check.remediation)}">${escapeHtml(check.remediation)}</code>
                   <button type="button" data-role="copy-fix" class="chip" title="Copy this command">${icons.copy(14)}<span>Copy</span></button>
                 </div>`
              : ""
          }
          ${
            check.status !== "passed" && CHECK_GUIDANCE[check.id]
              ? `<p class="mt-1 text-[11.5px] leading-relaxed text-warn">${escapeHtml(CHECK_GUIDANCE[check.id])}</p>`
              : ""
          }
          ${
            isPhpCheck(check.id) && check.status !== "passed"
              ? `<div class="mt-2 flex flex-wrap items-center gap-1">
                   <button type="button" data-role="install-php" class="chip chip-ok">${icons.download(14)}<span>Install PHP</span></button>
                   <button type="button" data-role="install-php-copy" class="chip" title="Copy the command instead">${icons.copy(14)}<span>Copy command</span></button>
                 </div>`
              : ""
          }
        `;
        row
          .querySelector('[data-role="install-php"]')
          ?.addEventListener("click", (event) => installPhp(event.currentTarget));
        row
          .querySelector('[data-role="install-php-copy"]')
          ?.addEventListener("click", () => openPhpInstallDialog({ hints: phpHints, onReload: () => loadChecks() }));
        row.querySelector('[data-role="copy-fix"]')?.addEventListener("click", async () => {
          const ok = await copyToClipboard(check.remediation);
          toast(
            ok
              ? { tone: "success", title: "Command copied", timeout: 2000 }
              : { tone: "error", title: "Clipboard unavailable", message: check.remediation },
          );
        });
        rows.append(row);
      }
      list.append(section);
    }
    body.append(list);
  }

  function renderEnvironment() {
    body.innerHTML = "";
    if (!environment) {
      body.innerHTML = `<div class="flex items-center justify-center gap-2 py-16 text-[12.5px] text-muted">${inlineSpinner(16)} Checking the environment…</div>`;
      return;
    }

    const intro = document.createElement("div");
    intro.className = `mb-4 rounded-[var(--radius-card)] border px-4 py-3 text-[12.5px] ${
      environment.ready
        ? "border-ok/40 bg-ok/10 text-ok"
        : "border-warn/40 bg-warn/10 text-warn"
    }`;
    intro.innerHTML = environment.ready
      ? "Every dependency Servora needs is installed."
      : "Some dependencies are missing. Install them with the commands below, then re-run the checks.";
    body.append(intro);

    const grid = document.createElement("div");
    grid.className = "grid gap-2 min-[900px]:grid-cols-2";
    for (const component of environment.components) {
      const style = STATUS_STYLE[component.status] ?? STATUS_STYLE.notApplicable;
      const card = document.createElement("article");
      card.className = "card flex flex-col gap-1 px-4 py-3";
      card.innerHTML = `
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-${component.status === "passed" ? "ok" : component.status === "failed" ? "err" : "warn"}">${style.icon(14)}</span>
          <h3 class="text-[13px] font-medium text-ink">${escapeHtml(component.label)}</h3>
        </div>
        <p class="text-[11.5px] leading-relaxed text-muted">${escapeHtml(component.detail)}</p>
        ${
          component.package
            ? `<div class="mt-1 flex items-start gap-1.5">
                 <code class="min-w-0 flex-1 truncate rounded-lg border border-line bg-panel-soft px-2.5 py-1.5 font-mono text-[11px] text-ink-soft" title="${escapeHtml(`sudo dnf install ${component.package}`)}">sudo dnf install ${escapeHtml(component.package)}</code>
                 <button type="button" data-role="copy-package" data-command="${escapeHtml(`sudo dnf install ${component.package}`)}" class="chip" title="Copy command">${icons.copy(14)}<span>Copy</span></button>
               </div>`
            : ""
        }
      `;
      card.querySelector('[data-role="copy-package"]')?.addEventListener("click", async (event) => {
        const command = event.currentTarget.dataset.command;
        const ok = await copyToClipboard(command);
        toast(
          ok
            ? { tone: "success", title: "Command copied", timeout: 2000 }
            : { tone: "error", title: "Clipboard unavailable", message: command, timeout: 9000 },
        );
      });
      grid.append(card);
    }
    body.append(grid);
  }

  function render() {
    renderHost((view === "checks" ? report?.host : environment?.host) ?? null);
    if (view === "checks") renderChecks();
    else renderEnvironment();
  }

  async function loadChecks() {
    report = null;
    render();
    // Recipes are a nice-to-have: a failure here must not break the checks.
    api
      .getPhpRuntimes()
      .then((info) => {
        phpHints = info?.installHints ?? [];
      })
      .catch(() => {
        phpHints = [];
      });
    try {
      report = await api.getDiagnostics();
    } catch (error) {
      toastError(error, "Diagnostics failed");
      body.innerHTML = "";
      body.append(
        placeholder({
          icon: icons.alert(20),
          title: "The checks could not run",
          message: error.message,
          tone: "danger",
          action: { label: "Retry", onClick: () => loadChecks() },
        }),
      );
      return;
    }
    render();
  }

  /** Install the distribution PHP-FPM through the privileged helper. */
  async function installPhp(button) {
    if (!button || button.disabled) return;
    button.disabled = true;
    button.lastElementChild.textContent = "Installing…";
    const progress = attachInstallProgress(button);
    toast({
      tone: "info",
      title: "Installing PHP-FPM",
      message: "Approve the Polkit prompt if it appears; dnf can take a minute.",
      timeout: 8000,
    });
    try {
      const report = await api.installPhpVersion("system");
      if (report?.success === false) {
        progress.finish({ failed: true });
        toast({
          tone: "error",
          title: "PHP-FPM could not be installed",
          message: report?.message ?? "dnf reported an error",
          hint: "Use Copy command and run it in a terminal instead.",
          timeout: 12000,
        });
      } else {
        progress.finish({});
        toast({
          tone: "success",
          title: "PHP-FPM installed",
          message: "The checks are re-run now; the pool may still need starting.",
          timeout: 5200,
        });
      }
    } catch (error) {
      progress.finish({ failed: true });
      toastError(error, "Could not install PHP-FPM");
    } finally {
      button.disabled = false;
      button.lastElementChild.textContent = "Install PHP";
      await loadChecks();
    }
  }

  /**
   * Thin progress strip under the Install button, fed by the helper's step
   * events. Re-rendering the checks removes it, so updates check `isConnected`.
   */
  function attachInstallProgress(button) {
    const strip = document.createElement("div");
    strip.className = "mt-2";
    strip.innerHTML = `
      <div class="flex items-baseline justify-between gap-2 text-[11.5px] text-muted">
        <span data-role="progress-label">Waiting for authorization…</span>
        <span data-role="progress-step" class="flex-none font-mono"></span>
      </div>
      <div class="progress-track mt-1 h-1.5" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div data-role="progress-bar" class="progress-bar is-working" style="width: 6%"></div>
      </div>
    `;
    button.parentElement?.after(strip);

    const bar = strip.querySelector('[data-role="progress-bar"]');
    const label = strip.querySelector('[data-role="progress-label"]');
    const step = strip.querySelector('[data-role="progress-step"]');
    const state = { total: 0, finished: 0, startedAt: Date.now(), done: false };

    const tick = setInterval(() => {
      if (!strip.isConnected) {
        clearInterval(tick);
        return;
      }
      const seconds = Math.round((Date.now() - state.startedAt) / 1000);
      step.textContent = `${state.total ? `step ${Math.min(state.finished + 1, state.total)}/${state.total} · ` : ""}${seconds}s`;
    }, 1000);

    activeProgress = {
      strip,
      apply(event) {
        state.total = Number(event.total) || state.total;
        if (event.description) label.textContent = event.description;
        if (event.state === "finished") {
          state.finished = Math.max(state.finished, Number(event.index) || 0);
        }
        const percent = state.total
          ? Math.min(100, Math.round((state.finished / state.total) * 100))
          : 6;
        bar.style.width = `${percent}%`;
        bar.classList.toggle("is-working", percent < 100);
      },
      finish({ failed = false } = {}) {
        state.done = true;
        clearInterval(tick);
        bar.style.width = failed ? bar.style.width : "100%";
        bar.classList.remove("is-working");
        bar.classList.add(failed ? "is-failed" : "is-done");
        label.textContent = failed ? "Failed" : "Done";
        setTimeout(() => strip.remove(), failed ? 2400 : 900);
        if (activeProgress && activeProgress.strip === strip) activeProgress = null;
      },
    };
    return activeProgress;
  }

  async function loadEnvironment() {
    environment = null;
    render();
    try {
      environment = await api.getEnvironment();
    } catch (error) {
      toastError(error, "Environment check failed");
    }
    render();
  }

  function copyReport() {
    const lines = [
      `Servora diagnostics — ${new Date(report.generatedAtMs).toLocaleString()}`,
      `Host: Fedora ${report.host.fedoraVersion ?? "?"} ${report.host.architecture}, kernel ${report.host.kernel ?? "?"}`,
      `SELinux: ${report.host.selinux}`,
      "",
      ...report.checks.map(
        (check) =>
          `[${check.status}] ${check.label}: ${check.detail}${check.remediation ? ` → ${check.remediation}` : ""}`,
      ),
    ];
    navigator.clipboard
      .writeText(lines.join("\n"))
      .then(() => toast({ tone: "ok", title: "Report copied", message: "Paste it into a bug report." }))
      .catch(() => toast({ tone: "warn", title: "Clipboard unavailable", message: "Could not copy the report." }));
  }

  async function runApacheCheck() {
    validateButton.disabled = true;
    try {
      const result = await api.validateApache();
      toast({
        tone: result.valid ? "ok" : "err",
        title: result.valid ? "Apache configuration is valid" : "Apache rejected the configuration",
        message: String(result.output ?? "").trim().split("\n").slice(-2).join(" ") || "No output.",
      });
    } catch (error) {
      toastError(error, "Config test failed");
    } finally {
      validateButton.disabled = false;
    }
  }

  async function reloadApache() {
    reloadButton.disabled = true;
    const pending = toast({
      tone: "info",
      title: "Reloading Apache",
      message: "Approve the Polkit prompt if one appears.",
      timeout: 8000,
    });
    try {
      const outcome = await api.reloadApache();
      if (outcome.success) {
        toast({ tone: "ok", title: "Apache reloaded", message: "The running configuration was refreshed." });
      } else {
        toast({
          tone: "err",
          title: "Reload failed",
          message: outcome.warnings?.[0] ?? "Check the Apache error log.",
        });
      }
    } catch (error) {
      if (error instanceof ServoraError && error.code === "authorization_cancelled") {
        toast({
          tone: "info",
          title: "Reload cancelled",
          message: "Nothing changed.",
        });
      } else {
        toastError(error, "Reload failed");
      }
    } finally {
      reloadButton.disabled = false;
      void pending;
    }
  }

  element.querySelectorAll("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      view = button.dataset.view;
      element
        .querySelectorAll("[data-view]")
        .forEach((other) => other.setAttribute("aria-pressed", String(other === button)));
      render();
      if (view === "checks" && !report) loadChecks();
      if (view === "environment" && !environment) loadEnvironment();
    });
  });

  refreshButton.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    refreshButton.disabled = true;
    try {
      if (view === "checks") await loadChecks();
      else await loadEnvironment();
    } finally {
      busy = false;
      refreshButton.disabled = false;
    }
  });

  validateButton.addEventListener("click", runApacheCheck);
  reloadButton.addEventListener("click", reloadApache);

  return {
    element,
    refresh: () => (view === "checks" ? loadChecks() : loadEnvironment()),
    commands: () => [
      {
        label: "Run the health checks",
        group: "Diagnostics",
        icon: icons.stethoscope,
        run: () => loadChecks(),
      },
      {
        label: "Copy the diagnostics report",
        group: "Diagnostics",
        icon: icons.copy,
        run: () => copyReport(),
      },
      { label: "Reload the environment matrix", group: "Diagnostics", icon: icons.refresh, run: () => loadEnvironment() },
    ],
    mount() {
      loadChecks();
    },
    unmount() {
      stopProgress();
      activeProgress = null;
    },
  };
}
