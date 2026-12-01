/**
 * Shared domain editor.
 *
 * One dialog, used from the Websites page (Rename domain) and from the Domain
 * manager (Edit). It changes the domain of a website and optionally points the
 * project's `.env` `APP_URL` at the new address.
 *
 * The `.env` part is offered only when the backend reports that the file really
 * exists and already holds an `APP_URL` key, so the switch can never promise
 * something that would not happen.
 */

import { api } from "../lib/ipc.js";
import { icons } from "../lib/icons.js";
import { escapeHtml } from "../lib/format.js";
import { openModal } from "./modal.js";
import { switchRow } from "./ui.js";
import { toast, toastError } from "./toast.js";

/**
 * @param {object} options
 * @param {string} options.id website id
 * @param {string} options.name website name (for the dialog title)
 * @param {string} options.domain current domain
 * @param {Function} [options.onSaved] called after a successful rename
 */
export function openDomainEditor({ id, name, domain, onSaved }) {
  const body = document.createElement("div");
  body.className = "grid gap-4";
  body.innerHTML = `
    <div class="grid gap-1.5">
      <label for="domain-edit" class="text-[12px] font-medium text-ink-soft">Domain</label>
      <input id="domain-edit" class="field w-full font-mono text-[12.5px]" type="text" spellcheck="false" autocomplete="off" value="${escapeHtml(domain)}" />
      <p data-role="domain-status" class="hidden text-[11.5px]"></p>
    </div>
    <div data-role="env" class="rounded-xl border border-line bg-panel-soft px-3.5 py-1">
      <p class="flex items-center gap-1.5 pt-2 text-[11.5px] text-muted">${icons.info(13)} Reading the project’s .env…</p>
    </div>
    <p class="text-[11.5px] leading-relaxed text-muted">
      The Apache VirtualHost and the hosts entry are renamed together; duplicate entries left behind by siteForge are cleaned up.
    </p>
  `;

  const input = body.querySelector("#domain-edit");
  const status = body.querySelector('[data-role="domain-status"]');
  const envSlot = body.querySelector('[data-role="env"]');

  /** @type {null | {exists:boolean, readable:boolean, appUrl:string|null, path:string, suggested:string}} */
  let env = null;
  let updateEnv = false;
  let envSwitch = null;

  const modal = openModal({
    title: "Edit domain",
    description: `${name} · currently ${domain}`,
    body,
    width: "max-w-lg",
    actions: [
      { label: "Cancel", onClick: (controller) => controller.close() },
      {
        label: "Save domain",
        primary: true,
        onClick: async (controller) => {
          const value = input.value.trim();
          if (!value) {
            controller.setError("Enter a domain.");
            return;
          }
          if (value === domain && !updateEnv) {
            controller.close();
            return;
          }
          controller.setError("");
          controller.setBusy(true, "Renaming…");
          try {
            const report = await api.renameWebsite(id, value, updateEnv);
            controller.close();
            announce(report);
            onSaved?.();
          } catch (error) {
            controller.setBusy(false);
            controller.setError(error.message, error.hint ?? "");
          }
        },
      },
    ],
  });

  function announce(report) {
    if (!report?.success) {
      toast({
        tone: "warn",
        title: "Domain not changed — rolled back",
        message: report?.message ?? "The operation did not complete.",
      });
      return;
    }
    const warnings = report.warnings ?? [];
    toast({
      tone: warnings.length ? "info" : "success",
      title: "Domain renamed",
      message: warnings[0] ?? `${report.websiteName ?? name} is now served by Apache.`,
    });
    for (const warning of warnings.slice(1)) {
      toast({ tone: "info", title: "Note", message: warning });
    }
  }

  async function loadEnv() {
    try {
      env = await api.getWebsiteEnv(id);
    } catch (error) {
      envSlot.innerHTML = `<p class="py-2 text-[11.5px] text-muted">The project’s <code class="font-mono">.env</code> could not be read.</p>`;
      toastError(error, "Could not read the .env");
      return;
    }

    if (!env.exists) {
      envSlot.innerHTML = `<p class="py-2 text-[11.5px] text-muted">No <code class="font-mono">.env</code> in this project, so <code class="font-mono">APP_URL</code> is left alone.</p>`;
      return;
    }
    if (!env.readable) {
      envSlot.innerHTML = `<p class="py-2 text-[11.5px] text-warn"><code class="font-mono">${escapeHtml(env.path)}</code> exists but could not be read, so <code class="font-mono">APP_URL</code> is left alone.</p>`;
      return;
    }
    if (!env.appUrl) {
      envSlot.innerHTML = `<p class="py-2 text-[11.5px] text-muted"><code class="font-mono">${escapeHtml(env.path)}</code> has no <code class="font-mono">APP_URL</code> line, so nothing is updated.</p>`;
      return;
    }

    envSlot.replaceChildren();
    envSwitch = switchRow({
      id: "domain-edit-env",
      label: "Update APP_URL in .env",
      // `switchRow` only renders a description when it is not empty; the text is
      // replaced as the domain field changes.
      description: `Will write ${env.suggested} to ${env.path}`,
      checked: true,
      onToggle: (next) => {
        updateEnv = next;
        renderEnvDescription();
      },
    });
    updateEnv = true;
    envSlot.append(envSwitch);
    renderEnvDescription();
  }

  function renderEnvDescription() {
    // switchRow owns one description paragraph; its text follows the switch.
    const note = envSlot?.querySelector("p");
    if (!note || !env) return;
    note.textContent = updateEnv
      ? `Will write http://${input.value.trim() || domain} to ${env.path}`
      : `Leaves ${env.path} at ${env.appUrl}`;
  }

  let timer = null;
  function refreshStatus() {
    clearTimeout(timer);
    const value = input.value.trim();
    if (!value) {
      status.classList.add("hidden");
      return;
    }
    timer = setTimeout(async () => {
      try {
        const result = await api.validateDomain(value);
        if (result.valid) {
          status.className = "text-[11.5px] text-ok";
          status.innerHTML = `${icons.check(13)} ${escapeHtml(result.domain)} resolves locally — ${escapeHtml(result.url)}`;
        } else {
          status.className = "text-[11.5px] text-err";
          status.innerHTML = `${icons.alert(13)} ${escapeHtml(result.message ?? "Invalid domain")}`;
        }
        status.classList.remove("hidden");
      } catch {
        status.classList.add("hidden");
      }
    }, 220);
  }

  input.addEventListener("input", () => {
    refreshStatus();
    renderEnvDescription();
  });

  loadEnv();

  return modal;
}
