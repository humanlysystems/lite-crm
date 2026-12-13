import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRecentSignIn } from "../auth/recent-sign-in";
import { requireRole, requireUser } from "../auth/require-user";
import { normaliseEmail } from "../crm/normalise";
import { emailHash, eraseSubject, exportSubject, summariseSubject } from "../privacy/subject";
import { AppError } from "../lib/errors";
import { parseJson } from "../lib/validate";
import type { AppEnv } from "../types";

// The address travels in the body, never the URL, so it stays out of access logs and browser history.
const Email = z.string().trim().max(254).email("Enter an email address.").transform((v) => normaliseEmail(v)!);
const FindBody = z.object({ email: Email });
const EraseBody = z.object({ email: Email, confirm: z.string().max(254) });

/** Settings › Import and export › Privacy requests. Admins only: it reaches every record, whoever owns it. */
export const privacyRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireRole("admin"))

  .post("/find", async (c) => {
    const { email } = await parseJson(c, FindBody);
    await auditStatement(c.env.DB, { actorId: c.get("user").id, action: "privacy.searched", detail: { emailHash: await emailHash(c.env.AUTH_SECRET, email) } }).run();
    return c.json(await summariseSubject(c.env.DB, email));
  })

  .post("/download", async (c) => {
    const { email } = await parseJson(c, FindBody);
    const file = await exportSubject(c.env.DB, c.env.FILES, email);
    await auditStatement(c.env.DB, { actorId: c.get("user").id, action: "privacy.downloaded", detail: { emailHash: await emailHash(c.env.AUTH_SECRET, email) } }).run();
    const name = `${email.replace("@", "-").replace(/[^a-z0-9._-]/g, "_")}-${new Date().toISOString().slice(0, 10)}.json`;
    return c.body(JSON.stringify(file, null, 2), 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    });
  })

  // Deleting someone's records can't be undone, so a stolen session cookie mustn't be enough.
  .post("/erase", requireRecentSignIn(), async (c) => {
    const { email, confirm } = await parseJson(c, EraseBody);
    if (normaliseEmail(confirm) !== email) throw new AppError(400, "invalid_input", "Type the email address exactly to confirm.");
    return c.json(await eraseSubject(c.env.DB, c.env.FILES, c.env.AUTH_SECRET, email, c.get("user").id));
  });
