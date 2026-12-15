import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { LEAD_FILE_MAX_BYTES } from "../src/crm/lead-files";
import { ORIGIN, json, seedUser, sessionAs, signIn } from "./helpers";

const PDF = new TextEncoder().encode("%PDF-1.7\n% minutes\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const XLSX = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0]);

type FileOut = { id: string; name: string; size: number; viewable: boolean; createdBy: { id: string } | null };
type Detail = { files: FileOut[]; timeline: { kind: string; action?: string; detail?: Record<string, unknown> }[] };

/** One file as the Files box sends it: the raw bytes, the name URL-encoded in X-File-Name. */
async function upload(env: Env, cookie: string, leadId: string, name: string, bytes: Uint8Array) {
  const res = await app.request(
    `/api/leads/${leadId}/files`,
    { method: "POST", headers: { Origin: ORIGIN, "X-Requested-With": "lite-crm", Cookie: cookie, "X-File-Name": encodeURIComponent(name) }, body: bytes },
    env,
  );
  return { status: res.status, body: (await res.json()) as { file: FileOut; error?: { code: string; message: string } } };
}

const fetchFile = (env: Env, cookie: string, path: string) => app.request(path, { headers: { Cookie: cookie } }, env);

async function newLead(env: Env, cookie: string, body: Record<string, unknown> = {}) {
  const res = await json<{ lead: { id: string; version: number } }>(env, cookie, "POST", "/api/leads", { name: "Nora Hunt", email: `nora-${crypto.randomUUID().slice(0, 8)}@riverbendauto.example`, ...body });
  expect(res.status).toBe(201);
  return res.body.lead;
}

describe("lead files", () => {
  it("keeps an uploaded file on the lead, its timeline and the list's count", async () => {
    const { env, cookie, user } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const up = await upload(env, cookie, lead.id, "Minutes - fleet demo 14 Dec.pdf", PDF);
    expect(up.status).toBe(201);
    expect(up.body.file).toMatchObject({ name: "Minutes - fleet demo 14 Dec.pdf", size: PDF.byteLength, viewable: true, createdBy: { id: user.id } });

    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(detail.body.files.map((f) => f.name)).toEqual(["Minutes - fleet demo 14 Dec.pdf"]);
    expect(detail.body.timeline).toContainEqual(expect.objectContaining({ action: "lead.file_added", detail: expect.objectContaining({ name: "Minutes - fleet demo 14 Dec.pdf" }) }));

    const list = await json<{ leads: { id: string; fileCount: number }[] }>(env, cookie, "GET", "/api/leads?view=all");
    expect(list.body.leads.find((l) => l.id === lead.id)?.fileCount).toBe(1);
  });

  it("opens a PDF in the tab and saves it on ?download=1, with the bytes as uploaded", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const { file } = (await upload(env, cookie, lead.id, "Plan é.pdf", PDF)).body;

    const view = await fetchFile(env, cookie, `/api/leads/${lead.id}/files/${file.id}`);
    expect(view.status).toBe(200);
    expect(view.headers.get("Content-Type")).toBe("application/pdf");
    expect(view.headers.get("Content-Disposition")).toBe(`inline; filename="Plan _.pdf"; filename*=UTF-8''Plan%20%C3%A9.pdf`);
    expect(view.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(view.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await view.arrayBuffer())).toEqual(PDF);

    const saved = await fetchFile(env, cookie, `/api/leads/${lead.id}/files/${file.id}?download=1`);
    expect(saved.headers.get("Content-Disposition")).toMatch(/^attachment; /);
  });

  it("sandboxes images, and always downloads Office files", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const png = (await upload(env, cookie, lead.id, "whiteboard.png", PNG)).body.file;
    const image = await fetchFile(env, cookie, `/api/leads/${lead.id}/files/${png.id}`);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Content-Security-Policy")).toContain("sandbox");

    const sheet = (await upload(env, cookie, lead.id, "Fleet pricing draft.xlsx", XLSX)).body.file;
    expect(sheet.viewable).toBe(false);
    const res = await fetchFile(env, cookie, `/api/leads/${lead.id}/files/${sheet.id}`);
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; /);
    expect(res.headers.get("Content-Type")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });

  it("refuses other types, files whose bytes don't match their name, empty and oversized files", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const page = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    expect((await upload(env, cookie, lead.id, "notes.html", page)).body.error?.code).toBe("bad_file_type");
    expect((await upload(env, cookie, lead.id, "minutes.pdf", page)).body.error?.code).toBe("bad_file_type");
    expect((await upload(env, cookie, lead.id, "photo.png", PDF)).body.error?.code).toBe("bad_file_type");
    expect((await upload(env, cookie, lead.id, "binary.txt", new Uint8Array([0x41, 0, 0x42]))).body.error?.code).toBe("bad_file_type");
    expect((await upload(env, cookie, lead.id, "empty.pdf", new Uint8Array(0))).body.error?.code).toBe("empty_file");
    expect((await upload(env, cookie, lead.id, "", PDF)).body.error?.code).toBe("bad_file_name");
    const big = new Uint8Array(LEAD_FILE_MAX_BYTES + 1);
    big.set(PDF);
    expect(await upload(env, cookie, lead.id, "big.pdf", big)).toMatchObject({ status: 413, body: { error: { code: "file_too_large" } } });
    expect((await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`)).body.files).toEqual([]);
  });

  it("keeps only the name from a path, without control characters", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const { file } = (await upload(env, cookie, lead.id, "C:\\Users\\jo\\Desktop\\min\nutes.txt", new TextEncoder().encode("Agreed: pilot in March."))).body;
    expect(file.name).toBe("minutes.txt");
  });

  it("removes a file for good, with a timeline line", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const { file } = (await upload(env, cookie, lead.id, "minutes.pdf", PDF)).body;
    const key = (await env.DB.prepare("SELECT r2_key FROM lead_files WHERE id = ?").bind(file.id).first<{ r2_key: string }>())!.r2_key;

    expect((await json(env, cookie, "DELETE", `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(200);
    expect(await env.FILES.get(key)).toBeNull();
    expect((await fetchFile(env, cookie, `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(404);
    const detail = await json<Detail>(env, cookie, "GET", `/api/leads/${lead.id}`);
    expect(detail.body.files).toEqual([]);
    expect(detail.body.timeline).toContainEqual(expect.objectContaining({ action: "lead.file_removed" }));
    expect((await json(env, cookie, "DELETE", `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(404);
  });

  it("a file belongs to its lead: another lead's id finds nothing", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const other = await newLead(env, cookie);
    const { file } = (await upload(env, cookie, lead.id, "minutes.pdf", PDF)).body;
    expect((await fetchFile(env, cookie, `/api/leads/${other.id}/files/${file.id}`)).status).toBe(404);
    expect((await json(env, cookie, "DELETE", `/api/leads/${other.id}/files/${file.id}`)).status).toBe(404);
  });

  it("an archived or converted lead's files can be opened but not changed", async () => {
    const { env, cookie } = await sessionAs("sales");
    const lead = await newLead(env, cookie);
    const { file } = (await upload(env, cookie, lead.id, "minutes.pdf", PDF)).body;
    expect((await json(env, cookie, "POST", `/api/leads/${lead.id}/archive`, { version: lead.version })).status).toBe(200);
    expect((await upload(env, cookie, lead.id, "more.pdf", PDF)).status).toBe(409);
    expect((await json(env, cookie, "DELETE", `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(409);
    expect((await fetchFile(env, cookie, `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(200);
  });

  it("a Viewer can open files but not upload or remove them", async () => {
    const admin = await sessionAs("admin");
    const lead = await newLead(admin.env, admin.cookie);
    const { file } = (await upload(admin.env, admin.cookie, lead.id, "minutes.pdf", PDF)).body;
    const viewer = await seedUser(admin.env, { role: "viewer" });
    const viewerCookie = await signIn(admin.env, admin.sent, viewer.email);
    expect((await fetchFile(admin.env, viewerCookie, `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(200);
    expect((await upload(admin.env, viewerCookie, lead.id, "more.pdf", PDF)).status).toBe(403);
    expect((await json(admin.env, viewerCookie, "DELETE", `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(403);
  });

  it("under own records only, another rep's lead files are out of reach", async () => {
    const admin = await sessionAs("admin");
    const owner = await seedUser(admin.env, { role: "sales" });
    const rep = await seedUser(admin.env, { role: "sales" });
    const repCookie = await signIn(admin.env, admin.sent, rep.email);
    expect((await json(admin.env, admin.cookie, "PUT", "/api/settings/general", { ownRecordsOnly: true })).status).toBe(200);
    const lead = await newLead(admin.env, admin.cookie, { ownerId: owner.id });
    const { file } = (await upload(admin.env, admin.cookie, lead.id, "minutes.pdf", PDF)).body;
    expect((await fetchFile(admin.env, repCookie, `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(404);
    expect((await upload(admin.env, repCookie, lead.id, "more.pdf", PDF)).status).toBe(404);
    expect((await json(admin.env, repCookie, "DELETE", `/api/leads/${lead.id}/files/${file.id}`)).status).toBe(404);
  });

  it("erasing a person's data deletes their leads' files too", async () => {
    const { env, cookie } = await sessionAs("admin");
    const email = `erase-${crypto.randomUUID().slice(0, 8)}@riverbendauto.example`;
    const lead = await newLead(env, cookie, { email });
    const { file } = (await upload(env, cookie, lead.id, "minutes.pdf", PDF)).body;
    const key = (await env.DB.prepare("SELECT r2_key FROM lead_files WHERE id = ?").bind(file.id).first<{ r2_key: string }>())!.r2_key;
    expect((await json(env, cookie, "POST", "/api/privacy/erase", { email, confirm: email })).status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM lead_files WHERE id = ?").bind(file.id).first()).toBeNull();
    expect(await env.FILES.get(key)).toBeNull();
  });

  it("erasing also deletes a stored file whose row is missing, and the download lists each lead's files", async () => {
    const { env, cookie } = await sessionAs("admin");
    const email = `erase-${crypto.randomUUID().slice(0, 8)}@riverbendauto.example`;
    const lead = await newLead(env, cookie, { email });
    await upload(env, cookie, lead.id, "minutes.pdf", PDF);
    const stray = `lead-files/${lead.id}/left-by-a-failed-upload`;
    await env.FILES.put(stray, PDF);

    const download = await json<{ leads: { id: string; files: { name: string; size: number }[] }[] }>(env, cookie, "POST", "/api/privacy/download", { email });
    expect(download.body.leads.find((l) => l.id === lead.id)?.files).toMatchObject([{ name: "minutes.pdf", size: PDF.byteLength }]);

    expect((await json(env, cookie, "POST", "/api/privacy/erase", { email, confirm: email })).status).toBe(200);
    expect((await env.FILES.list({ prefix: `lead-files/${lead.id}/` })).objects).toEqual([]);
  });
});
