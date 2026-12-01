/**
 * Command palette (Ctrl/Cmd+K) and the small global shortcut set.
 *
 * Everything it runs goes through the same commands the pages already call, so
 * the palette can never do something the UI cannot. It only adds a keyboard
 * path to the existing actions.
 */

import { icons } from "../lib/icons.js";
import { escapeHtml } from "../lib/format.js";

let current = null;

/** Open the palette. A second call while open closes it. */
export function openPalette({ actions, placeholder = "Search pages and actions…" }) {
  if (current) {
    closePalette();
    return;
  }

  const previousFocus = document.activeElement;
  const root = document.createElement("div");
  root.className =
    "fixed inset-0 z-[60] flex items-start justify-center bg-black/55 p-4 pt-[12vh] backdrop-blur-sm";
  root.setAttribute("role", "presentation");
  root.innerHTML = `
    <div class="card w-full max-w-xl overflow-hidden shadow-2xl" role="dialog" aria-modal="true" aria-label="Command palette">
      <div class="flex items-center gap-2 border-b border-line px-3.5 py-2.5">
        <span class="text-muted">${icons.search(15)}</span>
        <input
          data-role="query"
          class="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-muted focus:outline-none"
          type="text"
          spellcheck="false"
          autocomplete="off"
          placeholder="${escapeHtml(placeholder)}"
          aria-label="Command palette search"
title=""
        />
        <span class="kbd">Esc</span>
      </div>
      <ul data-role="list" class="max-h-[52vh] overflow-y-auto p-1.5" role="listbox" aria-label="Commands"></ul>
      <div class="flex items-center justify-between gap-3 border-t border-line px-3.5 py-2 text-[11px] text-muted">
        <span>↑↓ to move · Enter to run</span>
        <span>Ctrl K</span>
      </div>
    </div>
  `;

  document.body.append(root);

  const input = root.querySelector('[data-role="query"]');
  const list = root.querySelector('[data-role="list"]');
  let filtered = actions;
  let active = 0;

  function render() {
    if (filtered.length === 0) {
      list.innerHTML = `<li class="px-3 py-6 text-center text-[12.5px] text-muted">No matching command</li>`;
      return;
    }
    list.innerHTML = filtered
      .map((action, index) => {
        const selected = index === active;
        return `
        <li role="option" aria-selected="${selected}">
          <button type="button" data-index="${index}" class="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left ${
            selected ? "bg-panel-soft text-ink" : "text-ink-soft hover:bg-panel-soft/70"
          }">
            <span class="${selected ? "text-accent" : "text-muted"}">${action.icon?.(15) ?? icons.chevron(15)}</span>
            <span class="min-w-0 flex-1">
              <span class="block truncate text-[12.5px] font-medium">${escapeHtml(action.label)}</span>
              ${action.hint ? `<span class="block truncate text-[11px] text-muted">${escapeHtml(action.hint)}</span>` : ""}
            </span>
            ${action.group ? `<span class="badge">${escapeHtml(action.group)}</span>` : ""}
          </button>
        </li>`;
      })
      .join("");
    const node = list.querySelector('[aria-selected="true"]');
    node?.scrollIntoView({ block: "nearest" });
  }

  function applyFilter(query) {
    const needle = query.trim().toLowerCase();
    filtered = needle
      ? actions.filter((action) =>
          `${action.label} ${action.hint ?? ""} ${action.group ?? ""}`
            .toLowerCase()
            .includes(needle),
        )
      : actions;
    active = 0;
    render();
  }

  function run(action) {
    closePalette();
    try {
      action.run();
    } catch (error) {
      console.error("command failed", error);
    }
  }

  input.addEventListener("input", () => applyFilter(input.value));
  list.addEventListener("click", (event) => {
    const button = event.target.closest("[data-index]");
    if (!button) return;
    run(filtered[Number(button.dataset.index)]);
  });
  root.addEventListener("mousedown", (event) => {
    if (event.target === root) closePalette();
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closePalette();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      active = (active + delta + filtered.length) % filtered.length;
      render();
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (filtered[active]) run(filtered[active]);
    }
  });

  current = { root, previousFocus };
  render();
  requestAnimationFrame(() => input.focus());
}

export function closePalette() {
  if (!current) return;
  const { root, previousFocus } = current;
  current = null;
  root.remove();
  previousFocus?.focus?.();
}

export function paletteIsOpen() {
  return Boolean(current);
}

/**
 * Register the global shortcuts.
 *
 * Ctrl/Cmd+K opens the palette, Ctrl/Cmd+1…8 jump to a page and F5 (or Ctrl+R)
 * asks the active page to reload through the `servora:refresh` event.
 */
export function installShortcuts({ routes, activate, openPalette: open }) {
  window.addEventListener("keydown", (event) => {
    const modifier = event.ctrlKey || event.metaKey;
    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);

    if (modifier && event.key.toLowerCase() === "k") {
      event.preventDefault();
      open();
      return;
    }

    if (typing || event.altKey) return;

    if (modifier && /^[1-8]$/.test(event.key)) {
      const route = routes[Number(event.key) - 1];
      if (route) {
        event.preventDefault();
        activate(route.id);
      }
      return;
    }

    if (event.key === "F5" || (modifier && event.key.toLowerCase() === "r")) {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent("servora:refresh"));
    }
  });
}

/** True when a dialog owns the screen, so shortcuts should stay quiet. */
export function anyOverlayOpen() {
  return paletteIsOpen() || Boolean(document.getElementById("servora-modal-layer")?.childElementCount);
}
