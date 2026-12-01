/**
 * Logs page — journal entries for the three managed units via `journalctl`.
 */
import { api } from "../lib/ipc.js";
import { escapeHtml, relativeTime } from "../lib/format.js";
import { icons } from "../lib/icons.js";
import { getSettings } from "../lib/store.js";
import { inlineSpinner, placeholder } from "../components/ui.js";
import { select } from "../components/select.js";
import { toast, toastError } from "../components/toast.js";

const SERVICES = [
  { id: "httpd", label: "HTTPD" },
  { id: "php-fpm", label: "PHP-FPM" },
  { id: "mariadb", label: "MariaDB" },
];

const LEVELS = [
  { id: "all", label: "All levels" },
  { id: "errors", label: "Errors" },
  { id: "warnings", label: "Warnings" },
];

const LIMITS = [100, 300, 500, 1000, 2000];

export function Logs() {
  const element = document.createElement("div");
  element.className = "flex min-h-0 flex-1 flex-col gap-3";
  element.innerHTML = `
    <section class="card flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div class="flex flex-wrap items-center gap-3">
        <div class="segmented" role="tablist" aria-label="Service">
          ${SERVICES.map(
            (service) =>
              `<button data-service="${service.id}" role="tab" aria-pressed="${service.id === "httpd"}">${service.label}</button>`,
          ).join("")}
        </div>
        <div data-role="level"></div>
        <div class="flex items-center gap-2 text-[12px] text-muted">
          <span id="log-limit-label">Lines</span>
          <div data-role="limit" class="w-[76px]"></div>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <div class="relative min-w-[180px] flex-1">
          <span class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted">${icons.search(15)}</span>
          <input data-role="search" class="field w-full pl-9" type="search" placeholder="Filter lines" spellcheck="false" autocomplete="off" aria-label="Filter log lines" />
        </div>
        <button data-role="autorefresh" class="btn" aria-pressed="false" title="Keep re-reading the journal every 5 seconds">${icons.play(14)}<span>Live</span></button>
        <button data-role="refresh" class="btn">${icons.refresh(14)}<span>Refresh</span></button>
        <button data-role="download" class="btn btn-ghost px-2" title="Download the loaded lines as a .log file" aria-label="Download the loaded lines">${icons.download(14)}</button>
        <button data-role="copy" class="btn btn-ghost px-2" title="Copy visible logs" aria-label="Copy visible logs">${icons.copy(14)}</button>
      </div>
    </section>

    <section class="card flex min-h-0 flex-1 flex-col overflow-hidden">
      <header class="flex items-center justify-between gap-3 border-b border-line px-4 py-2 text-[11.5px] text-muted">
        <span data-role="summary">No logs loaded yet</span>
        <span data-role="updated" aria-live="polite">—</span>
      </header>
      <div data-role="body" class="scroll-area flex min-h-0 flex-1 flex-col"></div>
    </section>
  `;

  const refs = {
    body: element.querySelector('[data-role="body"]'),
    summary: element.querySelector('[data-role="summary"]'),
    updated: element.querySelector('[data-role="updated"]'),
    limit: element.querySelector('[data-role="limit"]'),
    refresh: element.querySelector('[data-role="refresh"]'),
    copy: element.querySelector('[data-role="copy"]'),
    autorefresh: element.querySelector('[data-role="autorefresh"]'),
    search: element.querySelector('[data-role="search"]'),
    download: element.querySelector('[data-role="download"]'),
  };

  const state = {
    service: "httpd",
    level: "all",
    limit: LIMITS.includes(getSettings().logLineLimit)
      ? getSettings().logLineLimit
      : 300,
    autoRefresh: false,
    query: "",
    loading: false,
    // A background (auto) refresh must not flash the header indicator.
    quiet: false,
    error: null,
    data: null,
  };

  const limitSelect = select({
    options: LIMITS.map((limit) => ({ value: String(limit), label: `${limit} lines` })),
    value: String(state.limit),
    ariaLabel: "Log line limit",
    onChange: (value) => {
      state.limit = Number(value) || 300;
      load();
    },
  });
  refs.limit.append(limitSelect.element);

  const levelSelect = select({
    options: LEVELS.map((level) => ({ value: level.id, label: level.label })),
    value: state.level,
    ariaLabel: "Log level",
    onChange: (value) => {
      state.level = value || "all";
      load();
    },
  });
  element.querySelector('[data-role="level"]').append(levelSelect.element);

  render();

  /** Loaded entries that match the filter box, in journal order. */
  function visibleEntries() {
    const entries = state.data?.entries ?? [];
    const needle = state.query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter((entry) =>
      `${entry.ident ?? ""} ${entry.message}`.toLowerCase().includes(needle),
    );
  }

  function summaryText() {
    if (state.error) return "Could not read the journal";
    if (!state.data) return "No logs loaded yet";
    const { count, requestedLines, truncated } = state.data;
    const shown = visibleEntries().length;
    const base =
      state.query.trim() && shown !== count
        ? `${shown} of ${count} lines (limit ${requestedLines})`
        : `${count} line${count === 1 ? "" : "s"} (limit ${requestedLines})`;
    return truncated ? `${base} · output truncated` : base;
  }

  function highlight(message) {
    const escaped = escapeHtml(message);
    const withLevels = escaped.replace(
      /\b(error|failed|failure|fatal|critical|warning|warn|refused|denied|exception)\b/gi,
      (match) => `<span class="text-err font-medium">${match}</span>`,
    );
    const needle = state.query.trim();
    if (!needle) return withLevels;
    // Highlight the filter term inside the already-escaped markup.
    const pattern = new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
    return withLevels.replace(
      pattern,
      '<mark class="rounded bg-accent/25 px-0.5 text-ink">$1</mark>',
    );
  }

  function render() {
    refs.summary.textContent = summaryText();
    // Once logs are on screen the body is not replaced while refreshing, so the
    // header carries the indicator instead of the list flashing away.
    if (state.loading && state.data && !state.quiet) {
      refs.updated.innerHTML = `<span class="inline-flex items-center gap-1.5">${inlineSpinner(11)} refreshing…</span>`;
    } else {
      refs.updated.textContent = state.data?.retrievedAtMs
        ? `fetched ${relativeTime(state.data.retrievedAtMs)}`
        : "—";
    }
    refs.autorefresh.setAttribute("aria-pressed", String(state.autoRefresh));
    refs.autorefresh.classList.toggle("btn-primary", state.autoRefresh);
    refs.refresh.disabled = state.loading;

    const entries = visibleEntries();
    // Empty, error and loading states are centred; a real list starts at the top
    // edge the way a log view should.
    refs.body.classList.toggle("justify-center", entries.length === 0);

    // The copy button is icon-only, so the label carries what it will copy.
    const copyLabel = entries.length
      ? `Copy ${entries.length} line${entries.length === 1 ? "" : "s"} to the clipboard`
      : "Nothing to copy yet";
    refs.copy.title = copyLabel;
    refs.copy.setAttribute("aria-label", copyLabel);

    if (state.loading && !state.data) {
      // The body is a column flex box with `justify-center`, so the row needs
      // `flex-1` + `justify-center` of its own to sit in the middle on both axes.
      refs.body.innerHTML = `<div class="flex flex-1 items-center justify-center gap-2 px-4 py-10 text-[12px] text-muted">${inlineSpinner(13)} reading journal…</div>`;
      return;
    }

    if (state.error) {
      refs.body.replaceChildren(
        placeholder({
          icon: icons.alert(20),
          tone: "error",
          title: "The journal could not be read",
          message:
            state.error.message + (state.error.hint ? ` — ${state.error.hint}` : ""),
          action: { label: "Try again", onClick: () => load() },
        }),
      );
      return;
    }

    if (entries.length === 0) {
      refs.body.replaceChildren(
        placeholder({
          icon: "○",
          title: "No matching journal entries",
          message: `systemd has not written any ${
            state.level === "all" ? "" : state.level === "errors" ? "error " : "warning "
          }entries for ${state.service}.service yet.`,
        }),
      );
      return;
    }

    const rows = entries
      .map((entry) => {
        const time = entry.timestamp
          ? escapeHtml(entry.timestamp.replace("T", " ").slice(0, 19))
          : "—";
        return `<div class="log-line">
          <span class="whitespace-nowrap text-muted">${time}</span>
          <span class="whitespace-nowrap text-ink-soft">${escapeHtml(entry.ident ?? "")}</span>
          <span class="break-words text-ink-soft">${highlight(entry.message)}</span>
        </div>`;
      })
      .join("");
    // Reading history must not be yanked away by a live refresh: only follow
    // the tail when the view is already there.
    const atBottom =
      refs.body.scrollHeight - refs.body.scrollTop - refs.body.clientHeight < 48;
    const previousTop = refs.body.scrollTop;
    refs.body.innerHTML = rows;
    refs.body.scrollTop = atBottom ? refs.body.scrollHeight : previousTop;
  }

  async function load({ silent = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    state.quiet = silent;
    state.error = null;
    render();
    try {
      state.data = await api.getServiceLogs({
        service: state.service,
        level: state.level,
        limit: state.limit,
      });
    } catch (error) {
      state.error = { message: error.message, hint: error.hint };
      if (!silent) toastError(error, "Could not load logs");
    } finally {
      state.loading = false;
      render();
    }
  }

  element.querySelectorAll("[data-service]").forEach((button) => {
    button.addEventListener("click", () => {
      state.service = button.dataset.service;
      state.data = null;
      element.querySelectorAll("[data-service]").forEach((other) => {
        const active = other.dataset.service === state.service;
        other.setAttribute("aria-pressed", String(active));
        other.setAttribute("aria-selected", String(active));
      });
      load();
    });
  });

  refs.refresh.addEventListener("click", () => load());

  refs.search.addEventListener("input", () => {
    state.query = refs.search.value;
    render();
  });

  refs.download.addEventListener("click", () => download());

  refs.autorefresh.addEventListener("click", () => {
    state.autoRefresh = !state.autoRefresh;
    startTimer();
    render();
  });

  refs.copy.addEventListener("click", async () => {
    const entries = state.data?.entries ?? [];
    if (entries.length === 0) {
      toast({ tone: "info", title: "Nothing to copy", message: "No log lines are loaded." });
      return;
    }
    const text = entries
      .map(
        (entry) =>
          `${entry.timestamp ?? ""} ${entry.ident ? `[${entry.ident}] ` : ""}${entry.message}`,
      )
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast({
        tone: "success",
        title: "Logs copied",
        message: `${entries.length} lines copied to the clipboard`,
        timeout: 2600,
      });
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand?.("copy");
      area.remove();
      toast(
        ok
          ? { tone: "success", title: "Logs copied", timeout: 2600 }
          : { tone: "error", title: "Clipboard unavailable", message: "Select the text and copy it manually." },
      );
    }
  });

  /** Save the loaded (filtered) lines as a plain .log file. */
  function download() {
    const entries = visibleEntries();
    if (entries.length === 0) {
      toast({ tone: "info", title: "Nothing to download", message: "No log lines are loaded." });
      return;
    }
    const text = entries
      .map(
        (entry) =>
          `${entry.timestamp ?? ""} ${entry.ident ? `[${entry.ident}] ` : ""}${entry.message}`,
      )
      .join("\n");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const blob = new Blob([`${text}\n`], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `servora-${state.service}-${stamp}.log`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    toast({
      tone: "success",
      title: "Log file downloaded",
      message: `${entries.length} lines from ${state.service}`,
      timeout: 3000,
    });
  }

  let timer = null;
  function startTimer() {
    if (timer) window.clearInterval(timer);
    timer = null;
    if (!state.autoRefresh) return;
    timer = window.setInterval(() => {
      if (!document.hidden) load({ silent: true });
    }, 5000);
  }

  return {
    element,
    refresh: () => load(),
    commands: () => [
      {
        label: "Focus the log filter",
        group: "Logs",
        icon: icons.search,
        run: () => refs.search.focus(),
      },
      {
        label: state.autoRefresh ? "Pause live logs" : "Start live logs",
        group: "Logs",
        icon: state.autoRefresh ? icons.stop : icons.play,
        run: () => {
          state.autoRefresh = !state.autoRefresh;
          startTimer();
          render();
        },
      },
      { label: "Reload the journal", group: "Logs", icon: icons.refresh, run: () => load() },
      { label: "Download the loaded lines", group: "Logs", icon: icons.download, run: download },
    ],
    mount() {
      load();
    },
    unmount() {
      if (timer) window.clearInterval(timer);
      timer = null;
    },
  };
}
