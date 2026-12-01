/**
 * Domains — the Domain Manager.
 *
 * Shows every entry in the hosts file, which of them Servora owns, and which
 * website each one serves. Rows inside Servora's block can be edited; entries
 * owned by another tool are listed read-only so nothing is rewritten by guess.
 */

import { api } from "../lib/ipc.js";
import { icons } from "../lib/icons.js";
import { escapeHtml } from "../lib/format.js";
import { inlineSpinner, placeholder } from "../components/ui.js";
import { skeletonRows } from "../components/skeleton.js";
import { toast, toastError } from "../components/toast.js";
import { openDomainEditor } from "../components/domainEditor.js";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "managed", label: "Managed" },
  { id: "unmanaged", label: "Other tools" },
];

export function Domains() {
  const element = document.createElement("div");
  element.className = "flex min-h-0 flex-1 flex-col gap-4";

  element.innerHTML = `
    <div class="flex flex-wrap items-center gap-2">
      <div class="relative min-w-[200px] flex-1">
        <span class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted">${icons.search(15)}</span>
        <input data-role="search" class="field w-full pl-9" type="search" placeholder="Search domain or website" spellcheck="false" autocomplete="off" aria-label="Search domains" />
      </div>
      <div class="segmented" role="group" aria-label="Filter domains">
        ${FILTERS.map(
          (filter) =>
            `<button data-filter="${filter.id}" aria-pressed="${filter.id === "all"}">${filter.label}</button>`,
        ).join("")}
      </div>
      <button data-role="refresh" class="btn">${icons.refresh(14)}<span>Reload</span></button>    </div>

    <p data-role="hosts-path" class="truncate font-mono text-[11px] text-muted"></p>

    <div data-role="body" class="scroll-area min-h-0 flex-1"></div>
  `;

  const body = element.querySelector('[data-role="body"]');
  const hostsPath = element.querySelector('[data-role="hosts-path"]');
  const refresh = element.querySelector('[data-role="refresh"]');
  const search = element.querySelector('[data-role="search"]');

  let reload = async () => {};
  let payload = { domains: [], servoraWebsites: [], hostsPath: "" };
  let query = "";
  let filter = "all";

  function mount() {
    reload = async () => {
      body.innerHTML = skeletonRows(5);
      try {
        payload = await api.getManagedDomains();
        hostsPath.textContent = payload.hostsPath ?? "";
        render();
      } catch (error) {
        body.innerHTML = "";
        body.append(
          placeholder({
            icon: icons.alert(20),
            title: "The hosts file could not be read",
            message: error.message,
            tone: "danger",
            action: { label: "Try again", onClick: () => reload() },
          }),
        );
      }
    };
    reload();
  }

  function visibleDomains() {
    const needle = query.trim().toLowerCase();
    return (payload.domains ?? []).filter((entry) => {
      if (filter === "managed" && !entry.managed) return false;
      if (filter === "unmanaged" && entry.managed) return false;
      if (!needle) return true;
      return `${entry.domain} ${entry.website ?? ""}`.toLowerCase().includes(needle);
    });
  }

  function render() {
    body.innerHTML = "";
    const domains = visibleDomains();
    const all = payload.domains ?? [];
    const websites = payload.servoraWebsites ?? [];
    const managed = all.filter((entry) => entry.managed).length;

    if (all.length === 0) {
      body.append(
        placeholder({
          icon: icons.globe(22),
          title: "No domains in the hosts file yet",
          message:
            "Domains appear here as soon as a website is created. Servora keeps its entries inside one clearly marked block in /etc/hosts.",
          tone: "muted",
        }),
      );
      return;
    }

    const table = document.createElement("div");
    table.className = "card overflow-hidden";
    table.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2 text-[11.5px] text-muted">
        <span data-role="count">Showing ${domains.length} of ${all.length}</span>
        <span>${managed} managed by Servora · ${all.length - managed} from other tools</span>
      </div>
      ${
        domains.length === 0
          ? `<p class="px-4 py-10 text-center text-[12.5px] text-muted">No domain matches this search or filter.</p>`
          : `<table class="data-table">
              <thead>
                <tr>
                  <th>Domain</th>
                  <th>Website</th>
                  <th>Address</th>
                  <th>Owner</th>
                  <th class="cell-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${domains
                  .map(
                    (entry) => `
                  <tr>
                    <td class="cell-mono cell-strong">${escapeHtml(entry.domain)}</td>
                    <td>${escapeHtml(entry.website ?? "—")}</td>
                    <td class="cell-mono">${escapeHtml(entry.ip)}</td>
                    <td>${
                      entry.managed
                        ? `<span class="badge state-active"><span class="dot"></span>Servora</span>`
                        : `<span class="badge"><span class="dot"></span>Other tool</span>`
                    }</td>
                    <td class="cell-actions">
                      <div class="inline-flex items-center gap-1">
                        <button type="button" class="chip" data-copy="${escapeHtml(entry.domain)}" title="Copy the domain">${icons.copy(14)}<span>Copy</span></button>
                        <button type="button" class="chip" data-open="${escapeHtml(entry.domain)}" title="Open http://${escapeHtml(entry.domain)}">${icons.external(14)}<span>Open</span></button>
                        ${
                          entry.websiteId
                            ? `<button type="button" class="chip" data-edit-domain="${escapeHtml(entry.websiteId)}" data-domain="${escapeHtml(entry.domain)}" data-website="${escapeHtml(entry.website ?? "")}">${icons.pencil(14)}<span>Edit</span></button>`
                            : ""
                        }
                      </div>
                    </td>
                  </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>`
      }
    `;
    body.append(table);

    table.querySelectorAll("[data-copy]").forEach((button) => {
      button.addEventListener("click", async () => {
        const domain = button.dataset.copy;
        try {
          await navigator.clipboard.writeText(domain);
          toast({ tone: "success", title: "Domain copied", message: domain, timeout: 2000 });
        } catch {
          toast({ tone: "error", title: "Clipboard unavailable", message: domain });
        }
      });
    });

    table.querySelectorAll("[data-open]").forEach((button) => {
      button.addEventListener("click", () => openDomain(button.dataset.open));
    });

    table.querySelectorAll("[data-edit-domain]").forEach((button) => {
      button.addEventListener("click", () => {
        openDomainEditor({
          id: button.dataset.editDomain,
          name: button.dataset.website || "Website",
          domain: button.dataset.domain,
          onSaved: () => reload(),
        });
      });
    });

    // A managed domain whose website no longer exists: say so instead of
    // listing it silently.
    const knownIds = new Set(websites.map((site) => site.websiteId));
    const knownNames = new Set(websites.map((site) => site.website));
    const orphans = all.filter(
      (entry) =>
        entry.managed &&
        entry.websiteId &&
        !knownIds.has(entry.websiteId) &&
        !knownNames.has(entry.website),
    );
    if (orphans.length) {
      const warning = document.createElement("div");
      warning.className =
        "mt-4 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-[12px] text-warn";
      warning.innerHTML = `
        <p class="font-medium">These domains point at a website Servora no longer knows</p>
        <ul class="mt-1.5 grid gap-1 font-mono text-[11.5px]">
          ${orphans
            .map((entry) => `<li>${escapeHtml(entry.domain)} → ${escapeHtml(entry.website ?? "—")}</li>`)
            .join("")}
        </ul>
        <p class="mt-2 text-[11.5px] text-warn/80">Create the website again, or delete the line from your hosts file.</p>
      `;
      body.append(warning);
    }

    // Websites whose domain is missing from the hosts file.
    const missing = websites.filter(
      (site) => !all.some((entry) => entry.domain === site.domain),
    );
    if (missing.length) {
      const warning = document.createElement("div");
      warning.className =
        "mt-4 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-[12px] text-warn";
      warning.innerHTML = `
        <p class="font-medium">These websites have no entry inside the Servora block</p>
        <ul class="mt-1.5 grid gap-1 font-mono text-[11.5px]">
          ${missing.map((site) => `<li>${escapeHtml(site.domain)} → ${escapeHtml(site.website)}</li>`).join("")}
        </ul>
        <p class="mt-2 text-[11.5px] text-warn/80">Edit the website and save it again to rewrite the hosts entry.</p>
      `;
      body.append(warning);
    }

    const note = document.createElement("p");
    note.className = "mt-4 text-[11.5px] leading-relaxed text-muted";
    note.textContent =
      "Only lines inside the “# BEGIN SERVORA MANAGED DOMAINS” block are rewritten. Entries added by other tools, including old siteForge lines, are left untouched and marked “Other tool”.";
    body.append(note);
  }

  async function openDomain(domain) {
    const url = `http://${domain}`;
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } catch {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.style.display = "none";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    }
  }

  search.addEventListener("input", () => {
    query = search.value;
    render();
  });
  element.querySelectorAll("[data-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      filter = button.dataset.filter;
      element
        .querySelectorAll("[data-filter]")
        .forEach((other) => other.setAttribute("aria-pressed", String(other === button)));
      render();
    });
  });
  refresh.addEventListener("click", () => reload());

  return {
    element,
    mount,
    refresh: () => reload(),
    commands: () => [
      {
        label: "Focus the domain search",
        hint: "Filter the domains table",
        group: "Domains",
        icon: icons.search,
        run: () => search.focus(),
      },
      {
        label: "Reload the domains list",
        group: "Domains",
        icon: icons.refresh,
        run: () => reload(),
      },
    ],
  };
}
