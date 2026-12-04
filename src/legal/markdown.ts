/**
 * A deliberately small Markdown subset for the Admin's own legal text: "## " / "### " headings, paragraphs,
 * "- " or "* " lists, **bold**, *italic*, and [links](https://… or mailto:…). Everything is HTML-escaped
 * first, so nothing the Admin types can become markup beyond this list: no raw HTML, no images, no scripts.
 */
function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function inline(escaped: string): string {
  return escaped
    .replace(/\[([^\]]+)\]\(((?:https:\/\/|mailto:)[^\s)]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
}

export function renderMarkdown(source: string): string {
  const blocks = source.replace(/\r\n?/g, "\n").split(/\n{2,}/);
  return blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const heading = block.match(/^(#{1,3})\s+(.+)$/);
      if (heading && !block.includes("\n")) {
        // The page title is the only h1; Admin headings start at h2.
        const level = Math.max(2, heading[1]!.length);
        return `<h${level}>${inline(escapeHtml(heading[2]!))}</h${level}>`;
      }
      const lines = block.split("\n");
      if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
        return `<ul>${lines.map((l) => `<li>${inline(escapeHtml(l.replace(/^\s*[-*]\s+/, "")))}</li>`).join("")}</ul>`;
      }
      return `<p>${lines.map((l) => inline(escapeHtml(l))).join("<br>")}</p>`;
    })
    .join("\n");
}
