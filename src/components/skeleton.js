/**
 * Skeleton placeholders.
 *
 * Pages render these while their first request is in flight, so a slow command
 * shows the shape of the content instead of a spinner floating in an empty
 * card. Widths vary a little so the blocks do not look like a table.
 */

const WIDTHS = ["88%", "64%", "76%", "52%", "70%"];

function bar(height = 10, width = "100%") {
  return `<span class="skeleton block" style="height:${height}px;width:${width}"></span>`;
}

/** Rows for a list or table placeholder. */
export function skeletonRows(count = 4, { leading = true } = {}) {
  const rows = Array.from({ length: count }, (_, index) => {
    const width = WIDTHS[index % WIDTHS.length];
    return `
      <div class="flex items-center gap-3 px-4 py-2.5" aria-hidden="true">
        ${leading ? `<span class="skeleton block h-8 w-8 flex-none rounded-lg"></span>` : ""}
        <span class="flex min-w-0 flex-1 flex-col gap-1.5">
          ${bar(10, width)}
          ${bar(8, "42%")}
        </span>
        ${bar(18, "56px")}
      </div>`;
  }).join("");
  return `<div class="card divide-y divide-line/60 py-1" role="status" aria-label="Loading">${rows}</div>`;
}

/** Cards for a grid placeholder. */
export function skeletonCards(count = 3, { height = 132 } = {}) {
  const cards = Array.from({ length: count }, (_, index) => {
    const width = WIDTHS[(index + 2) % WIDTHS.length];
    return `
      <div class="card flex flex-col gap-3 p-4" aria-hidden="true">
        <div class="flex items-center gap-3">
          <span class="skeleton block h-9 w-9 flex-none rounded-xl"></span>
          <span class="flex min-w-0 flex-1 flex-col gap-1.5">
            ${bar(10, width)}
            ${bar(8, "36%")}
          </span>
        </div>
        <span class="skeleton block" style="height:${Math.max(28, height - 84)}px;width:100%"></span>
        <div class="flex items-center gap-2">${bar(16, "84px")}${bar(16, "60px")}</div>
      </div>`;
  }).join("");
  return `<div class="grid gap-4 min-[920px]:grid-cols-2 min-[1240px]:grid-cols-3" role="status" aria-label="Loading">${cards}</div>`;
}

/** A short block of text lines, for detail panes. */
export function skeletonText(lines = 3) {
  const rows = Array.from({ length: lines }, (_, index) => bar(8, WIDTHS[index % WIDTHS.length])).join("");
  return `<div class="grid gap-2" role="status" aria-label="Loading">${rows}</div>`;
}
