/**
 * About — what Servora is, how it stays unprivileged, and where it keeps data.
 */

import { api } from "../lib/ipc.js";
import { icons } from "../lib/icons.js";
import { escapeHtml } from "../lib/format.js";
import { skeletonText } from "../components/skeleton.js";
import { copyToClipboard } from "../components/phpInstall.js";
import { toast, toastError } from "../components/toast.js";

const LINKS = [
  {
    label: "Repository",
    hint: "github.com/Ghaizan17/servora",
    url: "https://github.com/Ghaizan17/servora",
    icon: icons.code,
  },
  {
    label: "Changelog",
    hint: "What changed in each release",
    url: "https://github.com/Ghaizan17/servora/blob/main/CHANGELOG.md",
    icon: icons.logs,
  },
  {
    label: "Security model",
    hint: "Threat model and privilege separation",
    url: "https://github.com/Ghaizan17/servora/blob/main/docs/SECURITY.md",
    icon: icons.shield,
  },
];

export function About() {
  const element = document.createElement("div");
  element.className = "scroll-area flex min-h-0 flex-1 flex-col gap-4";

  element.innerHTML = `
    <section class="card flex flex-wrap items-center gap-4 px-5 py-4">
      <img src="/favicon.png" alt="" class="h-14 w-14 rounded-2xl border border-line object-cover" />
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-[15px] font-semibold text-ink">Servora</h2>
          <span data-role="version" class="badge"></span>
          <span data-role="root" class="hidden badge state-failed"><span class="dot"></span>running as root</span>
        </div>
        <p class="mt-0.5 text-[12.5px] text-muted">Local development environment manager for Fedora.</p>
        <p class="mt-1 font-mono text-[11.5px] text-muted"><span data-role="identifier">—</span> · <span data-role="license">—</span></p>
      </div>
    </section>

    <div class="grid gap-4 min-[900px]:grid-cols-[1.1fr_1fr]">
      <section class="card px-5 py-4">
        <h3 class="section-title">Build</h3>
        <dl data-role="build" class="mt-2 grid gap-x-4 gap-y-1.5 text-[12px] sm:grid-cols-[130px_1fr]">${skeletonText(4)}</dl>
      </section>

      <section class="card px-5 py-4">
        <h3 class="section-title">Links</h3>
        <ul class="mt-2 grid gap-1.5">
          ${LINKS.map(
            (link) => `
            <li>
              <button type="button" data-link="${escapeHtml(link.url)}" class="flex w-full items-center gap-2.5 rounded-[var(--radius-inner)] px-2 py-2 text-left transition-colors hover:bg-panel-soft">
                <span class="text-muted">${link.icon(14)}</span>
                <span class="min-w-0 flex-1">
                  <span class="block text-[12.5px] font-medium text-ink">${escapeHtml(link.label)}</span>
                  <span class="block truncate text-[11px] text-muted">${escapeHtml(link.hint)}</span>
                </span>
                <span class="text-muted">${icons.external(14)}</span>
              </button>
            </li>`,
          ).join("")}
        </ul>
      </section>
    </div>

    <section class="card px-5 py-4">
      <div class="flex items-center justify-between gap-3">
        <h3 class="section-title">Where data lives</h3>
        <span data-role="helper" class="badge"></span>
      </div>
      <dl data-role="paths" class="mt-3 grid gap-x-4 gap-y-2 text-[12px] sm:grid-cols-[150px_1fr]">${skeletonText(4)}</dl>
    </section>

    <section class="card px-5 py-4">
      <h3 class="section-title">How Servora works</h3>
      <ul class="mt-2 grid gap-2 text-[12.5px] leading-relaxed text-ink-soft">
        <li class="flex gap-2">${icons.shield(15)}<span>Service control uses systemd over D-Bus; Polkit asks you to authorize each change. No password is stored and no setuid helper exists.</span></li>
        <li class="flex gap-2">${icons.folder(15)}<span>Website changes (VirtualHosts, hosts entries, ACLs, SELinux contexts) run in a small helper through <code class="font-mono text-[11.5px]">pkexec</code>, only after Polkit approves them.</span></li>
        <li class="flex gap-2">${icons.alert(15)}<span>Every multi-step change is transactional: if one step fails the others are rolled back and the configuration is restored from a backup.</span></li>
        <li class="flex gap-2">${icons.info(15)}<span>Servora never disables SELinux and never writes outside <code class="font-mono text-[11.5px]">/etc/httpd/conf.d</code> and <code class="font-mono text-[11.5px]">/etc/hosts</code>.</span></li>
      </ul>
    </section>

    <section class="card px-5 py-4">
      <h3 class="section-title">Managed units</h3>
      <ul data-role="units" class="mt-2 flex flex-wrap gap-1.5 font-mono text-[11.5px] text-ink-soft">
        <li class="badge">httpd.service</li>
        <li class="badge">php-fpm.service</li>
        <li class="badge">mariadb.service</li>
      </ul>
      <p class="mt-2 text-[11.5px] text-muted">Servora refuses to control any other unit, so a compromised UI cannot reach the rest of the system.</p>
    </section>
  `;

  const refs = {
    version: element.querySelector('[data-role="version"]'),
    identifier: element.querySelector('[data-role="identifier"]'),
    license: element.querySelector('[data-role="license"]'),
    root: element.querySelector('[data-role="root"]'),
    build: element.querySelector('[data-role="build"]'),
    paths: element.querySelector('[data-role="paths"]'),
    helper: element.querySelector('[data-role="helper"]'),
    units: element.querySelector('[data-role="units"]'),
  };

  async function openLink(url) {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } catch (error) {
      toastError(error, "Could not open the link");
    }
  }

  element.querySelectorAll("[data-link]").forEach((button) => {
    button.addEventListener("click", () => openLink(button.dataset.link));
  });

  async function load() {
    try {
      const info = await api.getAppInfo();
      refs.version.textContent = `v${info.version}`;
      refs.identifier.textContent = info.identifier;
      refs.license.textContent = info.license;
      refs.root.classList.toggle("hidden", !info.runningAsRoot);

      const rows = [
        ["Version", info.version],
        ["Identifier", info.identifier],
        ["License", info.license],
        ["Configuration", info.configPath],
        ["Application log", info.logPath],
        ["Managed units", info.managedUnits.join(", ")],
      ];
      refs.build.innerHTML = rows
        .map(
          ([label, value]) => `
          <dt class="text-muted">${escapeHtml(label)}</dt>
          <dd class="min-w-0 break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(value)}</dd>`,
        )
        .join("");
      refs.units.innerHTML = info.managedUnits
        .map((unit) => `<li class="badge">${escapeHtml(unit)}</li>`)
        .join("");
    } catch (error) {
      refs.build.innerHTML = `<dd class="text-[12px] text-err">${escapeHtml(error.message)}</dd>`;
    }

    try {
      const paths = await api.getSitePaths();
      const rows = [
        ["Configuration", paths.configDir],
        ["Website metadata", paths.dataDir],
        ["Backups", paths.backupsDir],
        ["Apache configs", paths.apacheConfDir],
        ["Hosts file", paths.hostsFile],
        ["Privileged helper", paths.helperPath],
      ];
      refs.paths.innerHTML = rows
        .map(
          ([label, value]) => `
          <dt class="text-muted">${escapeHtml(label)}</dt>
          <dd class="flex min-w-0 items-center gap-1.5">
            <span class="min-w-0 flex-1 break-all font-mono text-[11.5px] text-ink-soft">${escapeHtml(value)}</span>
            <button type="button" class="chip" data-copy="${escapeHtml(value)}" title="Copy this path">${icons.copy(14)}<span>Copy</span></button>
          </dd>`,
        )
        .join("");
      refs.paths.querySelectorAll("[data-copy]").forEach((button) => {
        button.addEventListener("click", async () => {
          const ok = await copyToClipboard(button.dataset.copy);
          toast(
            ok
              ? { tone: "success", title: "Path copied", message: button.dataset.copy, timeout: 2200 }
              : { tone: "error", title: "Clipboard unavailable", message: button.dataset.copy },
          );
        });
      });
      refs.helper.className = `badge ${paths.helperInstalled ? "state-active" : "state-failed"}`;
      refs.helper.innerHTML = `<span class="dot"></span>${paths.helperInstalled ? "Helper installed" : "Helper missing"}`;
    } catch (error) {
      refs.paths.innerHTML = `<dd class="text-[12px] text-err">${escapeHtml(error.message)}</dd>`;
    }
  }

  return {
    element,
    mount: load,
    refresh: load,
    commands: () => [
      {
        label: "Open the repository",
        group: "About",
        icon: icons.external,
        run: () => openLink("https://github.com/Ghaizan17/servora"),
      },
      {
        label: "Open the changelog",
        group: "About",
        icon: icons.logs,
        run: () => openLink("https://github.com/Ghaizan17/servora/blob/main/CHANGELOG.md"),
      },
    ],
  };
}
