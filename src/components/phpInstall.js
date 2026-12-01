/**
 * "Install PHP" help.
 *
 * The PHP page installs packages itself (through the privileged helper and
 * Polkit). This dialog is the manual fallback: the exact commands, ready to
 * copy, shown from the PHP page and Diagnostics.
 */

import { icons } from "../lib/icons.js";
import { openModal, escapeHtml } from "./modal.js";
import { toast } from "./toast.js";

/** Fallback used when the backend could not supply its own recipes. */
export const DEFAULT_PHP_HINTS = [
  {
    label: "Distribution PHP-FPM",
    command: "sudo dnf install -y php php-fpm",
    note: "Installs PHP plus php-fpm.service, the pool Apache proxies to.",
  },
];

/** Copy text with the clipboard API, falling back to a hidden textarea. */
export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand?.("copy");
    area.remove();
    return Boolean(ok);
  }
}

/**
 * Show the install recipes.
 *
 * @param {object} options
 * @param {Array<{label:string, command:string, note?:string}>} [options.hints]
 * @param {() => void} [options.onReload] re-run whatever detected the runtimes
 * @param {string} [options.title] heading, overridden by the pool recipe
 * @param {string} [options.description] leading paragraph, likewise
 */
export function openPhpInstallDialog({
  hints = [],
  onReload,
  title = "Install PHP by hand",
  description = "If you would rather run it yourself, copy one of these commands.",
} = {}) {
  const recipes = hints.length ? hints : DEFAULT_PHP_HINTS;

  const body = document.createElement("div");
  body.className = "grid gap-3";
  body.innerHTML = `
    <p class="text-[12.5px] leading-relaxed text-ink-soft">
      Copy a command into a terminal, run the steps in order, then press
      <strong class="text-ink">Reload</strong> so the runtime, its pool socket and its
      systemd unit are picked up.
    </p>
    ${recipes
      .map(
        (hint, index) => `
      <div class="rounded-xl border border-line bg-panel-soft px-3.5 py-3">
        <div class="flex items-start justify-between gap-3">
          <p class="text-[12.5px] font-medium text-ink">${escapeHtml(hint.label)}</p>
          <button type="button" data-copy="${index}" class="btn btn-ghost shrink-0">${icons.copy(14)}<span>Copy</span></button>
        </div>
        <code class="mt-1.5 block break-all font-mono text-[12px] text-accent">${escapeHtml(hint.command)}</code>
        ${hint.note ? `<p class="mt-1.5 text-[11.5px] leading-relaxed text-muted">${escapeHtml(hint.note)}</p>` : ""}
      </div>`,
      )
      .join("")}
  `;

  for (const button of body.querySelectorAll("[data-copy]")) {
    button.addEventListener("click", async () => {
      const hint = recipes[Number(button.dataset.copy)];
      const ok = await copyToClipboard(hint.command);
      toast(
        ok
          ? { tone: "success", title: "Command copied", timeout: 2000 }
          : {
              tone: "error",
              title: "Clipboard unavailable",
              message: hint.command,
              timeout: 9000,
            },
      );
    });
  }

  return openModal({
    title,
    description,
    body,
    width: "max-w-xl",
    actions: [
      { label: "Close", onClick: (modal) => modal.close() },
      {
        label: "Reload",
        primary: true,
        onClick: (modal) => {
          modal.close();
          onReload?.();
        },
      },
    ],
  });
}
