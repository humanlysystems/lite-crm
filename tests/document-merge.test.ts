import { describe, expect, it } from "vitest";
import { escapeMarkdownValue, fillMergeFields, markPlaceholders, remainingPlaceholders } from "../src/documents/merge";
import { renderMarkdown } from "../src/legal/markdown";

describe("merge fields", () => {
  it("fills known fields, spaces inside the braces allowed", () => {
    const body = "Between {{company.legal_name}} and {{ client.company }}, dated {{today}}.";
    expect(fillMergeFields(body, { "company.legal_name": "Acme Labs Ltd", "client.company": "Globex", today: "4 Dec 2026" })).toBe(
      "Between Acme Labs Ltd and Globex, dated 4 Dec 2026.",
    );
  });

  it("leaves unknown and empty fields for the sender, and lists them once each", () => {
    const filled = fillMergeFields("{{deal.name}} {{client.address}} {{nope.field}} {{ client.address }}", { "deal.name": "Pilot", "client.address": "  " });
    expect(filled).toBe("Pilot {{client.address}} {{nope.field}} {{ client.address }}");
    expect(remainingPlaceholders(filled)).toEqual(["client.address", "nope.field"]);
  });

  it("nothing left means nothing blocks Send", () => {
    expect(remainingPlaceholders("All filled in.")).toEqual([]);
  });

  it("escapes values so they can't become Markdown", () => {
    const filled = fillMergeFields("Client: {{client.company}}", { "client.company": "**Evil** [click](https://evil.example) #1 a-b" });
    const html = renderMarkdown(filled);
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain("<a ");
    expect(html).toContain("**Evil** [click](https://evil.example) #1 a-b");
  });

  it("a value on its own line can't become a heading or list", () => {
    const html = renderMarkdown(fillMergeFields("{{client.company}}", { "client.company": "# Big" }) + "\n\n" + fillMergeFields("{{deal.name}}", { "deal.name": "- item" }));
    expect(html).toBe("<p># Big</p>\n<p>- item</p>");
  });

  it("values can't smuggle HTML either", () => {
    expect(renderMarkdown(fillMergeFields("{{deal.name}}", { "deal.name": "<script>x</script>" }))).toBe("<p>&lt;script&gt;x&lt;/script&gt;</p>");
  });

  it("a value that looks like a field is text: it doesn't block Send and isn't marked as missing", () => {
    const filled = fillMergeFields("Client: {{client.company}}.", { "client.company": "{{deal.name}} {x}" });
    expect(remainingPlaceholders(filled)).toEqual([]);
    const html = renderMarkdown(filled);
    expect(markPlaceholders(html)).toBe(html);
    expect(html).toBe("<p>Client: &#123;&#123;deal.name&#125;&#125; &#123;x&#125;.</p>");
  });

  it("escapeMarkdownValue flattens newlines", () => {
    expect(escapeMarkdownValue("a\nb")).toBe("a b");
  });

  it("marks what's left in the preview", () => {
    expect(markPlaceholders(renderMarkdown("Dear {{client.contact_name}},"))).toBe("<p>Dear <mark>{{client.contact_name}}</mark>,</p>");
  });
});

describe("document paper Markdown, as the mock's docBody", () => {
  it("a heading line with body text right under it is still a heading", () => {
    expect(renderMarkdown("## Scope\nThe work covers three entities.")).toBe("<h2>Scope</h2>\n<p>The work covers three entities.</p>");
  });

  it("each ordinary line of a document is its own paragraph; lists stay lists", () => {
    const source = "1. Uptime above 99.9%\n2. Reports in 24 hours\n- one\n- two";
    expect(renderMarkdown(source, { eachLineAParagraph: true })).toBe(
      "<p>1. Uptime above 99.9%</p>\n<p>2. Reports in 24 hours</p>\n<ul><li>one</li><li>two</li></ul>",
    );
    // Legal pages keep joining such lines inside one paragraph.
    expect(renderMarkdown("one\ntwo")).toBe("<p>one<br>two</p>");
  });
});
