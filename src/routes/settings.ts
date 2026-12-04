import { Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { parseJson } from "../lib/validate";
import { COMPANY_NAME_KEY, putSettingStatement } from "../settings-repo";
import type { AppEnv } from "../types";

const CompanyBody = z.object({ name: z.string().trim().min(1).max(120) });

export const settingsRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  .put("/company", requireRole("admin"), async (c) => {
    const { name } = await parseJson(c, CompanyBody);
    const actor = c.get("user");
    await c.env.DB.batch([
      putSettingStatement(c.env.DB, COMPANY_NAME_KEY, name, actor.id),
      auditStatement(c.env.DB, { actorId: actor.id, action: "settings.updated", objectType: "setting", objectId: COMPANY_NAME_KEY, detail: { name } }),
    ]);
    return c.json({ company: { name } });
  });
