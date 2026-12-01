/**
 * Servora frontend entry point.
 *
 * Builds the application shell (sidebar + header + view host) and swaps the
 * three pages. Pages own their own state and polling; the shell only handles
 * navigation, the theme and the "outside the desktop shell" fallback.
 */
import "./styles/app.css";
import { api, isTauri, onFullscreen } from "./lib/ipc.js";
import { icons } from "./lib/icons.js";
import { applyTheme, getSettings, loadSettings } from "./lib/store.js";
import { Dashboard } from "./pages/Dashboard.js";
import { Websites } from "./pages/Websites.js";
import { Domains } from "./pages/Domains.js";
import { Php } from "./pages/Php.js";
import { Logs } from "./pages/Logs.js";
import { Diagnostics } from "./pages/Diagnostics.js";
import { Settings } from "./pages/Settings.js";
import { About } from "./pages/About.js";
import { toastError } from "./components/toast.js";
import { initClosePrompt } from "./components/closeDialog.js";
import { installShortcuts, openPalette } from "./components/commandPalette.js";
import { saveSettings } from "./lib/store.js";
import { placeholder } from "./components/ui.js";
import { escapeHtml } from "./lib/format.js";

const ROUTES = [
  {
    id: "dashboard",
    label: "Dashboard",
    group: "Workspace",
    subtitle: "Control your local development stack.",
    icon: icons.dashboard,
    create: Dashboard,
  },
  {
    id: "websites",
    label: "Websites",
    group: "Workspace",
    subtitle: "Projects served by Apache on this machine.",
    icon: icons.globe,
    create: Websites,
  },
  {
    id: "domains",
    label: "Domains",
    group: "Workspace",
    subtitle: "Local domains and the hosts file Servora manages.",
    icon: icons.external,
    create: Domains,
  },
  {
    id: "php",
    label: "PHP",
    group: "Workspace",
    subtitle: "Runtimes and the version each project uses.",
    icon: icons.code,
    create: Php,
  },
  {
    id: "logs",
    label: "Logs",
    group: "Workspace",
    subtitle: "Journal entries for the managed units.",
    icon: icons.logs,
    create: Logs,
  },
  {
    id: "diagnostics",
    label: "Diagnostics",
    group: "System",
    subtitle: "Health checks and environment setup.",
    icon: icons.stethoscope,
    create: Diagnostics,
  },
  {
    id: "settings",
    label: "Settings",
    group: "System",
    subtitle: "Preferences, security and application info.",
    icon: icons.settings,
    create: Settings,
  },
  {
    id: "about",
    label: "About",
    group: "System",
    subtitle: "How Servora stays unprivileged, and where it keeps data.",
    icon: icons.info,
    create: About,
  },
];

const NAV_GROUPS = ["Workspace", "System"];

function buildShell() {
  const app = document.getElementById("app");
  app.innerHTML = `
    <div class="flex h-screen overflow-hidden">
      <aside class="flex w-[212px] flex-none flex-col border-r border-line bg-panel/50 px-3 py-4">
        <div class="flex items-center gap-2.5 px-3">
          <img src="/favicon.png" alt="" class="h-9 w-9 rounded-[10px] border border-line object-cover" />
          <div class="min-w-0">
            <p class="truncate text-[15px] font-semibold leading-tight text-ink">Servora</p>
            <p class="truncate text-[11px] leading-tight text-muted">Environment</p>
          </div>
        </div>

        <nav class="mt-5 flex flex-col gap-0.5" aria-label="Main navigation">
          ${NAV_GROUPS.map(
            (group) => `
            <p class="nav-group-label">${group}</p>
            ${ROUTES.filter((route) => route.group === group)
              .map(
                (route) => `
              <button class="nav-item" data-route="${route.id}" title="${escapeHtml(route.subtitle)}">
                ${route.icon(16)}
                <span class="truncate">${route.label}</span>
                <span class="nav-shortcut" aria-hidden="true">${ROUTES.indexOf(route) + 1}</span>
              </button>`,
              )
              .join("")}`,
          ).join("")}
        </nav>

        <div class="mt-auto flex flex-col gap-1 px-3 text-[11px] text-muted">
          <div class="flex items-center gap-2">
            <span data-role="connection-dot" class="dot size-1.5"></span>
            <span data-role="connection" class="truncate">connecting…</span>
          </div>
          <p data-role="version" class="truncate font-mono text-[11px]">Servora</p>
        </div>
      </aside>

      <main class="flex min-w-0 flex-1 flex-col">
        <header class="flex items-center justify-between gap-4 border-b border-line px-5 py-3">
          <div class="min-w-0">
            <h1 data-role="title" class="text-[15px] font-semibold text-ink">Dashboard</h1>
            <p data-role="subtitle" class="truncate text-[12px] text-muted"></p>
          </div>
          <div class="flex items-center gap-2">
            <button data-role="palette" class="btn btn-sm btn-ghost gap-2 text-muted" title="Search pages and actions (Ctrl K)">
              ${icons.search(14)}<span class="hidden md:inline">Search</span><span class="kbd hidden md:inline-flex">Ctrl K</span>
            </button>
            <button data-role="fullscreen" class="btn btn-sm btn-ghost h-7 w-7 px-0 text-muted" aria-pressed="false" title="Fullscreen (F11)" aria-label="Toggle fullscreen">
              <span data-role="fullscreen-icon">${icons.expand(14)}</span>
            </button>
          </div>
        </header>
        <div data-role="view" class="flex min-h-0 flex-1 flex-col px-5 py-4"></div>
      </main>
    </div>

    <div data-role="unsupported" class="hidden fixed inset-0 z-40 grid place-items-center bg-app px-6 text-center">
      <div class="max-w-md">
        <p class="text-[15px] font-semibold text-ink">Desktop shell required</p>
        <p data-role="unsupported-message" class="mt-2 text-[12.5px] leading-relaxed text-muted"></p>
      </div>
    </div>
  `;

  return {
    view: app.querySelector('[data-role="view"]'),
    title: app.querySelector('[data-role="title"]'),
    subtitle: app.querySelector('[data-role="subtitle"]'),
    connection: app.querySelector('[data-role="connection"]'),
    connectionDot: app.querySelector('[data-role="connection-dot"]'),
    version: app.querySelector('[data-role="version"]'),
    unsupported: app.querySelector('[data-role="unsupported"]'),
    unsupportedMessage: app.querySelector('[data-role="unsupported-message"]'),
    palette: app.querySelector('[data-role="palette"]'),
    fullscreen: app.querySelector('[data-role="fullscreen"]'),
    fullscreenIcon: app.querySelector('[data-role="fullscreen-icon"]'),
    navButtons: [...app.querySelectorAll("[data-route]")],
  };
}

async function main() {
  const shell = buildShell();
  let current = null;

  function activate(routeId, { force = false } = {}) {
    const route = ROUTES.find((candidate) => candidate.id === routeId) ?? ROUTES[0];
    if (!force && current?.route.id === route.id) {
      window.dispatchEvent(new CustomEvent("servora:refresh"));
      return;
    }

    // `unmount` is optional: pages without timers or pollers do not define it.
    try {
      current?.page.unmount?.();
    } catch (error) {
      console.error(`failed to unmount ${current?.route.id}`, error);
    }

    shell.view.replaceChildren();
    current = null;

    shell.title.textContent = route.label;
    shell.subtitle.textContent = route.subtitle;
    shell.navButtons.forEach((button) => {
      const active = button.dataset.route === route.id;
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });

    try {
      const page = route.create();
      shell.view.appendChild(page.element);
      current = { route, page };
      page.mount();
    } catch (error) {
      // A broken page must not strand the user on an empty window.
      console.error(`failed to open ${route.id}`, error);
      shell.view.replaceChildren(
        placeholder({
          icon: icons.alert(22),
          title: `${route.label} could not be opened`,
          message: error?.message ?? "Unknown error",
          tone: "danger",
          action: { label: "Try again", onClick: () => activate(route.id) },
        }),
      );
    }

    if (location.hash !== `#${route.id}`) location.hash = route.id;
  }

  /** Commands the palette offers: the active page's own, plus navigation and view. */
  function paletteActions() {
    const routeActions = ROUTES.map((route, index) => ({
      label: route.label,
      hint: `${route.subtitle} · Ctrl ${index + 1}`,
      group: "Go to",
      icon: route.icon,
      run: () => activate(route.id),
    }));

    const settings = getSettings();
    const nextTheme =
      settings.theme === "dark" ? "light" : settings.theme === "light" ? "system" : "dark";
    const viewActions = [
      {
        label: "Reload this page",
        hint: "Re-read the data the current page shows · F5",
        group: "View",
        icon: icons.refresh,
        run: () => activate(current?.route.id ?? "dashboard", { force: true }),
      },
      {
        label: `Theme: switch to ${nextTheme}`,
        hint: `Currently ${settings.theme}`,
        group: "View",
        icon: icons.settings,
        run: async () => {
          try {
            await saveSettings({ theme: nextTheme });
          } catch (error) {
            toastError(error, "Could not change the theme");
          }
        },
      },
      {
        label: fullscreen ? "Leave fullscreen" : "Enter fullscreen",
        hint: "F11 · also in the View menu",
        group: "View",
        icon: fullscreen ? icons.collapse : icons.expand,
        run: () => toggleFullscreen(),
      },
    ];

    let pageActions = [];
    try {
      pageActions = current?.page.commands?.() ?? [];
    } catch (error) {
      console.error("could not collect page commands", error);
    }

    return [...pageActions, ...routeActions, ...viewActions];
  }

  function showPalette() {
    openPalette({ actions: paletteActions() });
  }

  // ------------------------------------------------------------- fullscreen

  // The native window is the only source of truth: the flag below is whatever
  // the window reported last, never what the UI hopes happened.
  let fullscreen = false;

  function renderFullscreen(next) {
    fullscreen = Boolean(next);
    shell.fullscreen.setAttribute("aria-pressed", String(fullscreen));
    shell.fullscreen.classList.toggle("text-accent", fullscreen);
    shell.fullscreen.title = fullscreen ? "Leave fullscreen (F11)" : "Fullscreen (F11)";
    shell.fullscreenIcon.innerHTML = fullscreen ? icons.collapse(14) : icons.expand(14);
  }

  async function toggleFullscreen() {
    if (!isTauri()) return;
    try {
      renderFullscreen(await api.toggleFullscreen());
    } catch (error) {
      toastError(error, "Fullscreen could not be changed");
    }
  }

  async function syncFullscreen() {
    if (!isTauri()) return;
    try {
      renderFullscreen(await api.getFullscreen());
    } catch {
      // A window without fullscreen support simply stays in windowed mode.
      renderFullscreen(false);
    }
  }

  /** True while a dialog or the palette wants Escape for itself. */
  function overlayOpen() {
    const modalLayer = document.getElementById("servora-modal-layer");
    return Boolean(
      modalLayer?.childElementCount ||
        document.querySelector('[aria-label="Command palette"]'),
    );
  }

  shell.navButtons.forEach((button) => {
    button.addEventListener("click", () => activate(button.dataset.route));
  });
  shell.palette.addEventListener("click", () => showPalette());
  shell.fullscreen.addEventListener("click", () => toggleFullscreen());
  installShortcuts({ routes: ROUTES, activate: (id) => activate(id), openPalette: showPalette });

  // Fullscreen keys live here, once: F11 toggles, Escape leaves it only when no
  // dialog or palette is waiting for the same key. A second listener would
  // toggle twice and leave the window unchanged.
  window.addEventListener("keydown", (event) => {
    if (event.key === "F11") {
      event.preventDefault();
      toggleFullscreen();
      return;
    }
    if (event.key === "Escape" && fullscreen && !overlayOpen()) {
      event.preventDefault();
      toggleFullscreen();
    }
  });

  // The window reports its own transitions (menu entry, window manager, F11).
  onFullscreen((next) => renderFullscreen(next));

  // Pages listen for this to re-read their data; the palette and F5 both use it.
  window.addEventListener("servora:refresh", () => {
    current?.page.refresh?.();
  });

  window.addEventListener("hashchange", () => {
    const id = location.hash.replace("#", "");
    if (id) activate(id);
  });

  await loadSettings();
  applyTheme(getSettings().theme);

  // Ask before the window closes; the backend keeps it open and waits.
  initClosePrompt();

  activate(ROUTES.some((r) => r.id === location.hash.replace("#", ""))
    ? location.hash.replace("#", "")
    : "dashboard");

  if (!isTauri()) {
    shell.unsupported.classList.remove("hidden");
    shell.unsupportedMessage.textContent =
      "This page is being served by Vite without Tauri, so the Rust backend is not available. Run `npm run app:dev` to start the full application.";
    return;
  }

  try {
    const info = await api.getAppInfo();
    shell.version.textContent = `v${info.version} · ${info.identifier}`;
  } catch (error) {
    toastError(error, "Could not read application info");
  }

  // Lightweight connection indicator, one wording, one place: the rail footer.
  async function updateConnection() {
    try {
      const response = await api.getServicesStatus();
      // `error` means systemd itself is unreachable: that is a failure, not an
      // idle environment, so the dot is red rather than grey.
      const reachable = !response.error;
      const running = Number(response.running ?? 0);
      const total = Number(response.total ?? 0);
      shell.connection.textContent = reachable
        ? `${running} of ${total} running`
        : "systemd offline";
      shell.connectionDot.style.backgroundColor = !reachable
        ? "var(--color-err)"
        : running > 0
          ? "var(--color-ok)"
          : "var(--color-muted)";
    } catch {
      shell.connection.textContent = "backend offline";
      shell.connectionDot.style.backgroundColor = "var(--color-err)";
    }
  }

  updateConnection();
  window.setInterval(updateConnection, 5000);

  // Read the real window state once at start (the window manager may have
  // restored a fullscreen session, or the menu may have been used already).
  syncFullscreen();
}

main().catch((error) => {
  console.error(error);
  const app = document.getElementById("app");
  if (app) {
    app.innerHTML = `<div class="grid h-screen place-items-center px-8 text-center">
      <div class="max-w-md">
        <p class="text-[15px] font-semibold text-ink">Servora could not start</p>
        <p class="mt-2 text-[12.5px] text-muted">${escapeHtml(error?.message ?? String(error))}</p>
      </div>
    </div>`;
  }
});
