import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { loadDocRoute, loadDocRouteSummaries, loadDocRouteSummary } from "../src/documents/repo";
import { loadRoute, loadRoutes } from "../src/invoices/approvals";

// The light, many-at-once route loaders used by lists: same rows as the one-document loaders, grouped by
// subject, without the drawn signature or the link hash.

const SENT_AT = "2026-11-01T10:00:00.000Z";

async function documentWithRoute(id: string) {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO documents (id, subject_type, subject_id, title, status, body_markdown, sent_at, created_at, updated_at) VALUES (?, 'lead', 'lead-x', 'NDA', 'sent', 'Text', ?, ?, ?)",
    ).bind(id, SENT_AT, SENT_AT, SENT_AT),
    // A row from an earlier round (before this Send) never counts.
    env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, status, created_at) VALUES (?, 'document', ?, 1, 'approve', 'returned', '2026-10-01T00:00:00.000Z')").bind(
      `${id}-old`,
      id,
    ),
    env.DB.prepare(
      "INSERT INTO route_recipients (id, subject_type, subject_id, step, role, email, name, token_hash, signature_image, typed_name, status, created_at) VALUES (?, 'document', ?, 2, 'sign', 'a@x.example', 'Ann', ?, 'data:image/png;base64,AAAA', 'Ann A', 'signed', ?)",
    ).bind(`${id}-sign`, id, `hash-${id}`, SENT_AT),
    env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES (?, 'document', ?, 1, 'approve', ?)").bind(`${id}-approve`, id, SENT_AT),
  ]);
}

describe("route loaders", () => {
  it("loads many documents' live routes in one go, without the signature image or link hash", async () => {
    await documentWithRoute("doc-a");
    await documentWithRoute("doc-b");
    const routes = await loadDocRouteSummaries(env.DB, ["doc-a", "doc-b", "doc-none"]);
    expect([...routes.keys()]).toEqual(["doc-a", "doc-b", "doc-none"]);
    expect(routes.get("doc-a")!.map((r) => r.id)).toEqual(["doc-a-approve", "doc-a-sign"]);
    expect(routes.get("doc-none")).toEqual([]);
    for (const row of routes.get("doc-b")!) {
      expect(row).not.toHaveProperty("signature_image");
      expect(row).not.toHaveProperty("token_hash");
    }
    // Same rows, in the same order, as the full loader the PDF uses.
    const full = await loadDocRoute(env.DB, "doc-a");
    expect(await loadDocRouteSummary(env.DB, "doc-a")).toEqual(full.map(({ signature_image: _image, token_hash: _hash, ...rest }) => rest));
  });

  it("loads many invoices' routes in one go, as loadRoute does one at a time", async () => {
    const at = "2026-11-02T10:00:00.000Z";
    await env.DB.batch(
      ["inv-a", "inv-b"].flatMap((id) => [
        env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES (?, 'invoice', ?, 2, 'approve', ?)").bind(`${id}-2`, id, at),
        env.DB.prepare("INSERT INTO route_recipients (id, subject_type, subject_id, step, role, created_at) VALUES (?, 'invoice', ?, 1, 'approve', ?)").bind(`${id}-1`, id, at),
      ]),
    );
    const routes = await loadRoutes(env.DB, ["inv-a", "inv-b"]);
    expect(routes.get("inv-a")).toEqual(await loadRoute(env.DB, "inv-a"));
    expect(routes.get("inv-b")!.map((r) => r.id)).toEqual(["inv-b-1", "inv-b-2"]);
  });
});
