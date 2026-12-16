import { type Context, Hono } from "hono";
import { z } from "zod";
import { auditStatement } from "../audit";
import { requireRole, requireUser } from "../auth/require-user";
import { requireWriter } from "../crm/common";
import { PROVIDERS, type Provider, authorizeUrl, exchangeCode, mailboxAddress, providerReady, revokeAccess } from "../email-sync/providers";
import {
  BACKFILL_MS,
  EXCLUDED_KEY,
  type MailboxRow,
  type MailboxSyncJob,
  TOKEN_PURPOSE,
  exclusionEntry,
  parseList,
  teamExclusions,
  workspaceDomain,
} from "../email-sync/sync";
import { base64url, randomToken, sha256Hex } from "../lib/crypto";
import { AppError } from "../lib/errors";
import { enforceLimit } from "../lib/rate-limit";
import { newId } from "../lib/ids";
import { openSecret, sealSecret } from "../lib/secret-box";
import { nowIso } from "../lib/time";
import { parseJson } from "../lib/validate";
import { putSettingStatement } from "../settings-repo";
import type { AppEnv } from "../types";

// Gmail and Outlook sync (mock email-sync). Your profile › Email connects, pauses and disconnects one's own mailbox;
// Settings › Email sync is the Admin's: providers, the team's "Don't log mail with" list and everyone's mailboxes.

/** A sign-in started here must come back within this long. */
const OAUTH_STATE_MS = 10 * 60 * 1000;
const MAX_EXCLUSIONS = 200;
/** Where the provider's redirect lands the person afterwards. */
const PROFILE_EMAIL_PATH = "/settings/profile/email";

const ProviderBody = z.object({ provider: z.enum(PROVIDERS as [Provider, ...Provider[]]) });
const StateBody = z.object({ state: z.enum(["on", "paused"]) });
const ExcludedBody = z.object({ excluded: z.array(z.string().max(254)).max(MAX_EXCLUSIONS) });
const DisconnectBody = z.object({ remove: z.boolean().default(false) });

const providersJson = (env: Env) => Object.fromEntries(PROVIDERS.map((p) => [p, providerReady(env, p)])) as Record<Provider, boolean>;

/** Entries as stored, or a 400 naming the first one that is neither an address nor a domain. */
function exclusionList(values: string[]): string[] {
  const entries = values.map((value) => {
    const entry = exclusionEntry(value);
    if (!entry) throw new AppError(400, "invalid_input", `"${value.trim()}" isn't an address or a domain.`);
    return entry;
  });
  return [...new Set(entries)];
}

async function mailboxJson(db: D1Database, row: MailboxRow) {
  // Every email on the timelines that this person's mailbox added, including ones another mailbox claimed first.
  const logged = await db
    .prepare("SELECT count(DISTINCT substr(source_ref, 6, 64)) AS n FROM activities WHERE source_ref LIKE 'sync:%' AND created_by = ?")
    .bind(row.user_id)
    .first<{ n: number }>();
  return {
    id: row.id,
    provider: row.provider,
    address: row.address,
    state: row.state,
    stateChangedAt: row.state_changed_at,
    lastSyncedAt: row.last_synced_at,
    loggedCount: logged?.n ?? 0,
    excluded: parseList(row.excluded),
  };
}

const ownMailbox = (c: Context<AppEnv>) => c.env.DB.prepare("SELECT * FROM mailboxes WHERE user_id = ?").bind(c.get("user").id).first<MailboxRow>();

async function requireOwnMailbox(c: Context<AppEnv>): Promise<MailboxRow> {
  const row = await ownMailbox(c);
  if (!row) throw new AppError(404, "not_found", "No mailbox is connected.");
  return row;
}

/**
 * Gives back the provider's access and forgets the mailbox. With `remove`, every email it logged comes off the
 * timelines too; otherwise they stay, still marked as from that mailbox.
 */
async function disconnect(c: Context<AppEnv>, mailbox: MailboxRow, remove: boolean): Promise<void> {
  const db = c.env.DB;
  // A token that no longer opens (AUTH_SECRET changed) can't be revoked; the row is forgotten all the same.
  const token = await openSecret(c.env.AUTH_SECRET, TOKEN_PURPOSE, mailbox.refresh_token).catch(() => null);
  if (token) await revokeAccess(mailbox.provider, token);
  // source_ref is "sync:<64-character key>:<table>:<id>" (src/email-sync/sync.ts). created_by is the mailbox owner on
  // every row a mailbox adds, so this finds them all, also those under a claim another mailbox made first.
  const now = nowIso();
  const removals = remove
    ? [
        // Recorded for this person first (the rows are still there to read): like Remove from timeline, these never
        // come back, even if a mailbox is connected again. Other people's mailboxes and rows are left alone.
        db
          .prepare("INSERT OR IGNORE INTO synced_email_removals (message_key, user_id, created_at) SELECT DISTINCT substr(source_ref, 6, 64), ?, ? FROM activities WHERE source_ref LIKE 'sync:%' AND created_by = ?")
          .bind(mailbox.user_id, now, mailbox.user_id),
        db.prepare("INSERT OR IGNORE INTO synced_email_removals (message_key, user_id, created_at) SELECT message_key, ?, ? FROM synced_emails WHERE mailbox_id = ?").bind(mailbox.user_id, now, mailbox.id),
        db.prepare("DELETE FROM activities WHERE source_ref LIKE 'sync:%' AND created_by = ?").bind(mailbox.user_id),
      ]
    : [];
  await db.batch([
    ...removals,
    db.prepare("DELETE FROM mailboxes WHERE id = ?").bind(mailbox.id),
    auditStatement(db, { actorId: c.get("user").id, action: "email_sync.disconnected", objectType: "user", objectId: mailbox.user_id, detail: { provider: mailbox.provider, removed: remove } }),
  ]);
}

/** Back to Your profile › Email after the provider's sign-in, with what happened in the query. */
const backToProfile = (c: Context<AppEnv>, outcome: "connected" | "denied" | "failed" | "expired") => c.redirect(`${PROFILE_EMAIL_PATH}?${outcome === "connected" ? "connected=1" : `error=${outcome}`}`);

/** Stores the mailbox the person just signed in to, replacing a stopped one, and queues its first sync. */
async function saveMailbox(c: Context<AppEnv>, provider: Provider, address: string, refreshToken: string): Promise<void> {
  const db = c.env.DB;
  const user = c.get("user");
  const now = nowIso();
  const sealed = await sealSecret(c.env.AUTH_SECRET, TOKEN_PURPOSE, refreshToken);
  const backfillFrom = new Date(Date.now() - BACKFILL_MS).toISOString();
  const existing = await ownMailbox(c);
  // Connecting the same mailbox again carries on where it stopped; another mailbox starts with its own 30 days.
  const sameMailbox = existing?.provider === provider && existing.address === address;
  const id = existing?.id ?? newId();
  await db.batch([
    db
      .prepare(
        `INSERT INTO mailboxes (id, user_id, provider, address, refresh_token, state, state_changed_at, synced_until, connected_at)
         VALUES (?, ?, ?, ?, ?, 'on', ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET provider = excluded.provider, address = excluded.address, refresh_token = excluded.refresh_token,
           state = 'on', state_changed_at = excluded.state_changed_at, synced_until = ${sameMailbox ? "mailboxes.synced_until" : "excluded.synced_until"},
           synced_offset = ${sameMailbox ? "mailboxes.synced_offset" : "0"},
           connected_at = excluded.connected_at`,
      )
      .bind(id, user.id, provider, address, sealed, now, backfillFrom, now),
    auditStatement(db, { actorId: user.id, action: "email_sync.connected", objectType: "user", objectId: user.id, detail: { provider } }),
  ]);
  await c.env.JOBS.send({ type: "email_sync.mailbox", mailboxId: id } satisfies MailboxSyncJob);
}

export const emailSyncRoutes = new Hono<AppEnv>()
  .use("*", requireUser)

  // Your profile › Email.
  .get("/me", requireWriter, async (c) => {
    const row = await ownMailbox(c);
    return c.json({ providers: providersJson(c.env), mailbox: row ? await mailboxJson(c.env.DB, row) : null });
  })

  // Starts the provider's sign-in: a single-use state tied to this person, and a PKCE verifier kept here.
  .post("/connect", requireWriter, async (c) => {
    // Each Connect stores a sign-in in progress, so a person can't pile them up.
    await enforceLimit(c.env.AUTH_LIMITER, `mailbox-connect:${c.get("user").id}`);
    const { provider } = await parseJson(c, ProviderBody);
    if (!providerReady(c.env, provider)) throw new AppError(409, "not_set_up", "This provider isn't set up. An Admin turns it on in Settings › Email sync.");
    const existing = await ownMailbox(c);
    if (existing && existing.state !== "stopped") throw new AppError(409, "connected", "Disconnect the mailbox that's connected first.");
    const state = randomToken();
    const verifier = randomToken();
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    await c.env.DB.prepare("INSERT INTO oauth_states (state_hash, user_id, provider, verifier, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256Hex(state), c.get("user").id, provider, verifier, new Date(Date.now() + OAUTH_STATE_MS).toISOString())
      .run();
    return c.json({ url: authorizeUrl(c.env, provider, state, challenge) });
  })

  // The provider sends the person back here. The state must be one this same person started, for this provider.
  .get("/callback/:provider", requireWriter, async (c) => {
    const provider = c.req.param("provider") as Provider;
    const state = c.req.query("state") ?? "";
    const db = c.env.DB;
    const started = state
      ? await db.prepare("DELETE FROM oauth_states WHERE state_hash = ? AND user_id = ? AND provider = ? RETURNING verifier, expires_at").bind(await sha256Hex(state), c.get("user").id, provider).first<{ verifier: string; expires_at: string }>()
      : null;
    if (!started || started.expires_at <= nowIso()) return backToProfile(c, "expired");
    const code = c.req.query("code");
    if (!code || c.req.query("error")) return backToProfile(c, "denied");
    const tokens = await exchangeCode(c.env, provider, code, started.verifier);
    if (!tokens) return backToProfile(c, "failed");
    // A sign-in finished in a second tab after the first one connected: the new access is given back, the first kept.
    const existing = await ownMailbox(c);
    if (existing && existing.state !== "stopped") {
      await revokeAccess(provider, tokens.refreshToken);
      return backToProfile(c, "failed");
    }
    try {
      await saveMailbox(c, provider, await mailboxAddress(provider, tokens.accessToken), tokens.refreshToken);
    } catch (error) {
      console.error(JSON.stringify({ message: "email_sync.connect_failed", provider, error: String(error) }));
      return backToProfile(c, "failed");
    }
    return backToProfile(c, "connected");
  })

  // Pause and Resume. A stopped mailbox needs Connect again instead.
  .patch("/me", requireWriter, async (c) => {
    const { state } = await parseJson(c, StateBody);
    const row = await requireOwnMailbox(c);
    if (row.state === "stopped") throw new AppError(409, "stopped", "Connect this mailbox again to start syncing.");
    if (row.state !== state) await c.env.DB.prepare("UPDATE mailboxes SET state = ?, state_changed_at = ? WHERE id = ?").bind(state, nowIso(), row.id).run();
    return c.json({ mailbox: await mailboxJson(c.env.DB, (await ownMailbox(c))!) });
  })

  .put("/me/excluded", requireWriter, async (c) => {
    const { excluded } = await parseJson(c, ExcludedBody);
    const row = await requireOwnMailbox(c);
    await c.env.DB.prepare("UPDATE mailboxes SET excluded = ? WHERE id = ?").bind(JSON.stringify(exclusionList(excluded)), row.id).run();
    return c.json({ mailbox: await mailboxJson(c.env.DB, (await ownMailbox(c))!) });
  })

  .post("/me/disconnect", requireWriter, async (c) => {
    const { remove } = await parseJson(c, DisconnectBody);
    await disconnect(c, await requireOwnMailbox(c), remove);
    return c.json({ mailbox: null });
  })

  // Remove from timeline. The person whose mailbox logged it takes their own copies off and their mailbox never logs
  // it again; teammates' copies (maybe on records only they can open) stay. An Admin takes it off every record, for
  // everyone.
  .delete("/emails/:activityId", requireWriter, async (c) => {
    const db = c.env.DB;
    const user = c.get("user");
    const row = await db.prepare("SELECT source_ref, created_by FROM activities WHERE id = ? AND source_ref LIKE 'sync:%'").bind(c.req.param("activityId")).first<{ source_ref: string; created_by: string }>();
    if (!row) throw new AppError(404, "not_found", "Not found.");
    const everyone = user.role === "admin";
    if (row.created_by !== user.id && !everyone) throw new AppError(403, "forbidden", "Only the person whose mailbox it came from, or an Admin, can remove it.");
    const key = row.source_ref.slice(5, 69);
    // A range, not LIKE: D1 refuses LIKE patterns this long. ";" sorts right after ":".
    const range = [`sync:${key}:`, `sync:${key};`] as const;
    await db.batch([
      ...(everyone
        ? [
            db.prepare("DELETE FROM activities WHERE source_ref >= ? AND source_ref < ?").bind(...range),
            // An upsert: the claim row may be gone (released by a run that failed) while another mailbox's copy
            // went in, and the removal must still be recorded for every mailbox. mailbox_id '' marks no claimer.
            db
              .prepare("INSERT INTO synced_emails (message_key, mailbox_id, removed_at, created_at) VALUES (?, '', ?, ?) ON CONFLICT (message_key) DO UPDATE SET removed_at = coalesce(removed_at, excluded.removed_at)")
              .bind(key, nowIso(), nowIso()),
          ]
        : [
            db.prepare("DELETE FROM activities WHERE source_ref >= ? AND source_ref < ? AND created_by = ?").bind(...range, user.id),
            db.prepare("INSERT OR IGNORE INTO synced_email_removals (message_key, user_id, created_at) VALUES (?, ?, ?)").bind(key, user.id, nowIso()),
          ]),
      auditStatement(db, { actorId: user.id, action: "email_sync.email_removed", objectType: "activity", objectId: c.req.param("activityId"), detail: { forEveryone: everyone } }),
    ]);
    return c.json({ ok: true });
  })

  // Settings › Email sync (Admin).
  .get("/settings", requireRole("admin"), async (c) => {
    const db = c.env.DB;
    const { results } = await db.prepare("SELECT m.*, u.name AS user_name FROM mailboxes m JOIN users u ON u.id = m.user_id ORDER BY u.name COLLATE NOCASE").all<MailboxRow & { user_name: string }>();
    return c.json({
      providers: providersJson(c.env),
      domain: workspaceDomain(c.env),
      excluded: await teamExclusions(db),
      mailboxes: await Promise.all(results.map(async (row) => ({ ...(await mailboxJson(db, row)), userName: row.user_name }))),
    });
  })

  .put("/settings", requireRole("admin"), async (c) => {
    const { excluded } = await parseJson(c, ExcludedBody);
    const db = c.env.DB;
    const user = c.get("user");
    const list = exclusionList(excluded);
    await db.batch([putSettingStatement(db, EXCLUDED_KEY, JSON.stringify(list), user.id), auditStatement(db, { actorId: user.id, action: "email_sync.excluded_changed", detail: { count: list.length } })]);
    return c.json({ excluded: list });
  })

  // For someone who left: an Admin disconnects their mailbox. The emails it logged stay.
  .post("/mailboxes/:id/disconnect", requireRole("admin"), async (c) => {
    const row = await c.env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(c.req.param("id")).first<MailboxRow>();
    if (!row) throw new AppError(404, "not_found", "Not found.");
    await disconnect(c, row, false);
    return c.json({ ok: true });
  });
