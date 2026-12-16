import { type MailPerson, parseAddressList, syncedText } from "./text";

// Gmail and Outlook (Microsoft 365) behind one small interface: sign-in links, tokens, and reading messages. Access
// is read-only: Gmail's gmail.readonly scope and Microsoft Graph's Mail.Read.

export type Provider = "google" | "microsoft";
export const PROVIDERS: readonly Provider[] = ["google", "microsoft"];

/** Thrown when the provider refuses the mailbox's access: it was revoked, the password changed, or a policy ended it. */
export class MailboxAccessEnded extends Error {
  constructor(provider: Provider) {
    super(`${provider} ended the mailbox's access`);
    this.name = "MailboxAccessEnded";
  }
}

interface ProviderConfig {
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  clientId: (env: Env) => string | undefined;
  clientSecret: (env: Env) => string | undefined;
  /** Extra sign-in parameters: Google needs these to hand out a refresh token every time. */
  authorizeParams: Record<string, string>;
}

const CONFIG: Record<Provider, ProviderConfig> = {
  google: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/gmail.readonly",
    clientId: (env) => env.GOOGLE_CLIENT_ID,
    clientSecret: (env) => env.GOOGLE_CLIENT_SECRET,
    authorizeParams: { access_type: "offline", prompt: "consent" },
  },
  microsoft: {
    // "organizations": work and school accounts only, as the mock says (Microsoft 365).
    authorizeUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
    scope: "offline_access https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read",
    clientId: (env) => env.MICROSOFT_CLIENT_ID,
    clientSecret: (env) => env.MICROSOFT_CLIENT_SECRET,
    authorizeParams: { response_mode: "query", prompt: "select_account" },
  },
};

/** True when the Admin added this provider's client ID and secret. */
export const providerReady = (env: Env, provider: Provider): boolean => Boolean(CONFIG[provider].clientId(env) && CONFIG[provider].clientSecret(env));

export const redirectUri = (env: Env, provider: Provider): string => `${env.APP_ORIGIN}/api/email-sync/callback/${provider}`;

/** The provider's sign-in page for this person, with the state and PKCE challenge of this attempt. */
export function authorizeUrl(env: Env, provider: Provider, state: string, codeChallenge: string): string {
  const config = CONFIG[provider];
  const params = new URLSearchParams({
    client_id: config.clientId(env) ?? "",
    redirect_uri: redirectUri(env, provider),
    response_type: "code",
    scope: config.scope,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    ...config.authorizeParams,
  });
  return `${config.authorizeUrl}?${params}`;
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  error?: string;
}

async function requestToken(env: Env, provider: Provider, fields: Record<string, string>): Promise<TokenAnswer & { status: number }> {
  const config = CONFIG[provider];
  const body = new URLSearchParams({ client_id: config.clientId(env) ?? "", client_secret: config.clientSecret(env) ?? "", ...fields });
  const response = await fetch(config.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  return { status: response.status, ...((await response.json().catch(() => ({}))) as TokenAnswer) };
}

/** Trades the code from the sign-in redirect for tokens. Returns null when the provider refuses it. */
export async function exchangeCode(env: Env, provider: Provider, code: string, verifier: string): Promise<{ accessToken: string; refreshToken: string } | null> {
  const answer = await requestToken(env, provider, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri(env, provider) });
  return answer.access_token && answer.refresh_token ? { accessToken: answer.access_token, refreshToken: answer.refresh_token } : null;
}

/**
 * A fresh access token. Microsoft also hands out a new refresh token each time, which replaces the stored one.
 * invalid_grant means the access is over; anything else is a passing failure and throws for the next run to retry.
 */
export async function refreshAccess(env: Env, provider: Provider, refreshToken: string): Promise<{ accessToken: string; refreshToken: string | null }> {
  const answer = await requestToken(env, provider, { grant_type: "refresh_token", refresh_token: refreshToken, ...(provider === "microsoft" ? { scope: CONFIG.microsoft.scope } : {}) });
  if (answer.error === "invalid_grant") throw new MailboxAccessEnded(provider);
  if (!answer.access_token) throw new Error(`${provider} token refresh failed with status ${answer.status}`);
  return { accessToken: answer.access_token, refreshToken: answer.refresh_token ?? null };
}

/** Gives Google back its access on Disconnect. Microsoft has no revoke endpoint for one token; forgetting it is enough. */
export async function revokeAccess(provider: Provider, refreshToken: string): Promise<void> {
  if (provider !== "google") return;
  // A failed revoke must not keep someone connected: the token is forgotten either way.
  await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: refreshToken }) }).catch(() => undefined);
}

/** The email is no longer in the mailbox (deleted, or moved and given a new id) since it was listed. */
export class MessageGone extends Error {}

/** GET with the access token. A 401 means the access was taken back between the refresh and this call. */
async function getJson<T>(provider: Provider, accessToken: string, url: string, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, ...headers } });
  if (response.status === 401) throw new MailboxAccessEnded(provider);
  if (response.status === 404) throw new MessageGone(`${provider} answered 404`);
  if (!response.ok) throw new Error(`${provider} answered ${response.status}`);
  return (await response.json()) as T;
}

/** The address of the mailbox the person signed in to. */
export async function mailboxAddress(provider: Provider, accessToken: string): Promise<string> {
  if (provider === "google") return (await getJson<{ emailAddress: string }>(provider, accessToken, `${GMAIL}/profile`)).emailAddress.toLowerCase();
  const me = await getJson<{ mail: string | null; userPrincipalName: string }>(provider, accessToken, `${GRAPH}/me?$select=mail,userPrincipalName`);
  return (me.mail || me.userPrincipalName).toLowerCase();
}

/** One email as listed: enough to decide whether it is logged, before its text is fetched. */
export interface ListedMessage {
  providerId: string;
  /** The Message-ID header, the same in every mailbox that has this email. */
  messageId: string;
  at: string;
  subject: string;
  from: MailPerson | null;
  to: MailPerson[];
  cc: MailPerson[];
  hasAttachments: boolean;
}

export interface MessageContent {
  text: string;
  attachments: string[];
}

/** One listing: the emails, and where the next read starts (`readUntil`, and inside a busy second, what is read of it). */
export interface MailListing {
  messages: ListedMessage[];
  readUntil: string;
  /** Inside a second with more emails than one run reads: the provider ids of that second read so far. */
  seen: string[];
}

export interface MailReader {
  /**
   * Emails after `since`, oldest first. A non-empty `seen` means the read is inside a second holding more emails than
   * one run reads: it lists that whole second and goes on with the emails not in `seen`.
   */
  list(since: string, now: Date, seen?: readonly string[]): Promise<MailListing>;
  content(message: ListedMessage): Promise<MessageContent>;
}

/** The most emails one sync run looks at per mailbox; the rest wait for the next run, five minutes later. */
export const MESSAGES_PER_RUN = 100;
/**
 * The last minutes are read again on the next run: a provider can list an email a little after the time it carries.
 * The same email is never logged twice (synced_emails).
 */
const OVERLAP_MS = 5 * 60 * 1000;
/** Gmail is read in spans of at most a week, so one listing stays small even for a busy mailbox. */
const GMAIL_SPAN_MS = 7 * 24 * 60 * 60 * 1000;
const GMAIL_LIST_PAGES = 10;
/** A span too busy to list in GMAIL_LIST_PAGES pages is read again in quarters, down to this. */
const GMAIL_MIN_SPAN_MS = 60 * 60 * 1000;
/** Gmail allows a mailbox 250 quota units a second and each header read costs 5, so they go 10 at a time. */
const GMAIL_PARALLEL_READS = 10;
/**
 * The next emails of a busy second not read yet. Picked by id, not position: emails deleted or added since the last
 * run can't make one be skipped. Ends the second once none are left after these.
 */
function nextInBusySecond<T>(listed: readonly T[], idOf: (item: T) => string, seen: readonly string[], at: number, since: string, complete = true) {
  const read = new Set(seen);
  const unread = listed.filter((item) => !read.has(idOf(item)));
  const batch = unread.slice(0, MESSAGES_PER_RUN);
  const more = unread.length > batch.length || !complete;
  const next = more ? [...seen, ...batch.map(idOf)] : [];
  // The ids are stored on the mailbox row, which has a size limit: past this size, stop rather than store them.
  if (JSON.stringify(next).length > BUSY_SECOND_MAX_SEEN_CHARS) throw new Error("Too many emails in one second to read");
  return { batch, readUntil: more ? since : new Date(nextSecond(at)).toISOString(), seen: next };
}
/** A busy second is listed whole, unlike a span: the listing can't be narrowed further. Past this many pages, it stops. */
const GMAIL_BUSY_SECOND_PAGES = 200;
/** Microsoft lists a busy second in pages of this many, up to GRAPH_BUSY_SECOND_PAGES of them. */
const GRAPH_PAGE = 1000;
const GRAPH_BUSY_SECOND_PAGES = 100;
/** The largest list of a busy second's read ids kept on the mailbox row between runs (D1 rows hold up to 2 MB). */
const BUSY_SECOND_MAX_SEEN_CHARS = 512 * 1024;

/** The start of the second after the one `at` falls in. */
const nextSecond = (at: number): number => Math.floor(at / 1000) * 1000 + 1000;

/** Runs `work` over `items` with at most `limit` running at once, keeping the order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) results.push(...(await Promise.all(items.slice(i, i + limit).map(work))));
  return results;
}

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const GRAPH = "https://graph.microsoft.com/v1.0";

/** How far a read that saw everything up to `end` got, leaving the overlap to read again. */
const caughtUpTo = (since: string, end: number, now: Date): string => new Date(Math.max(Date.parse(since), Math.min(end, now.getTime() - OVERLAP_MS))).toISOString();

export function mailReader(provider: Provider, accessToken: string): MailReader {
  return provider === "google" ? gmailReader(accessToken) : outlookReader(accessToken);
}

interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

function decodeBase64url(data: string): string {
  const base64 = data.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "===".slice((base64.length + 3) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
}

/** The first text/plain and text/html parts, and the names of attached files, anywhere in the MIME tree. */
function walkGmailParts(part: GmailPart, found: { plain: string | null; html: string | null; files: string[] }): void {
  if (part.filename) found.files.push(part.filename);
  else if (part.mimeType === "text/plain" && part.body?.data && found.plain === null) found.plain = decodeBase64url(part.body.data);
  else if (part.mimeType === "text/html" && part.body?.data && found.html === null) found.html = decodeBase64url(part.body.data);
  for (const child of part.parts ?? []) walkGmailParts(child, found);
}

const headerValue = (headers: { name: string; value: string }[] | undefined, name: string): string => headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

/** The ids of the emails in [start, end), newest first; `cutOff` when there were more than `pages` pages. */
async function listGmailIds(get: <T>(url: string) => Promise<T>, start: number, end: number, pages = GMAIL_LIST_PAGES): Promise<{ ids: string[]; cutOff: boolean }> {
  const query = `after:${Math.floor(start / 1000)} before:${Math.ceil(end / 1000)} -in:drafts -in:chats`;
  const ids: string[] = [];
  let pageToken = "";
  for (let page = 0; page < pages; page++) {
    const listed = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(`${GMAIL}/messages?maxResults=500&q=${encodeURIComponent(query)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    ids.push(...(listed.messages ?? []).map((m) => m.id));
    if (!listed.nextPageToken) return { ids, cutOff: false };
    pageToken = listed.nextPageToken;
  }
  return { ids, cutOff: true };
}

function gmailReader(accessToken: string): MailReader {
  const get = <T>(url: string) => getJson<T>("google", accessToken, url);
  return {
    async list(since, now, seen = []) {
      const headerNames = ["From", "To", "Cc", "Subject", "Message-ID"].map((h) => `metadataHeaders=${h}`).join("&");
      const readHeaders = (some: string[]) => mapLimited(some, GMAIL_PARALLEL_READS, async (id): Promise<ListedMessage> => {
          const m = await get<{ id: string; internalDate: string; payload?: GmailPart }>(`${GMAIL}/messages/${id}?format=metadata&${headerNames}`);
          const headers = m.payload?.headers;
          return {
            providerId: m.id,
            messageId: headerValue(headers, "Message-ID") || `gmail:${m.id}`,
            at: new Date(Number(m.internalDate)).toISOString(),
            subject: headerValue(headers, "Subject"),
            from: parseAddressList(headerValue(headers, "From"))[0] ?? null,
            to: parseAddressList(headerValue(headers, "To")),
            cc: parseAddressList(headerValue(headers, "Cc")),
            hasAttachments: true,
          };
      });
      const start = Date.parse(since);
      if (seen.length > 0) return readBusySecond(start);
      let span = GMAIL_SPAN_MS;
      let listed = await listGmailIds(get, start, Math.min(start + span, now.getTime()));
      // Gmail lists newest first, so a cut-off listing would lose the oldest emails: list a shorter span instead.
      while (listed.cutOff && span > GMAIL_MIN_SPAN_MS) {
        span /= 4;
        listed = await listGmailIds(get, start, Math.min(start + span, now.getTime()));
      }
      // Still cut off at the shortest span: list it whole, so the oldest emails read first really are the oldest.
      if (listed.cutOff) listed = await listGmailIds(get, start, Math.min(start + span, now.getTime()), GMAIL_BUSY_SECOND_PAGES);
      if (listed.cutOff) throw new Error("Too many emails in one hour to list");
      const { ids } = listed;
      const end = Math.min(start + span, now.getTime());
      // The oldest ones first; the newer rest of the span waits for the next run.
      const batch = ids.slice(-MESSAGES_PER_RUN);
      const messages = await readHeaders(batch);
      messages.sort((a, b) => a.at.localeCompare(b.at));
      // after: counts whole seconds, so the next run starts a second early and sees the rest of that second too.
      const resumeAt = Date.parse(messages.at(-1)?.at ?? since) - 1000;
      // The whole batch sits in the first second: the next runs read the rest of that second, page by page.
      if (ids.length > batch.length && resumeAt <= start) return { messages, readUntil: since, seen: batch };
      const readUntil = ids.length > batch.length ? new Date(Math.max(resumeAt, nextSecond(start))).toISOString() : caughtUpTo(since, end, now);
      return { messages, readUntil, seen: [] };

      /**
       * The next emails of the second at `start` not read yet, oldest first. The listing ends two seconds on, since
       * after: and before: round to whole seconds; the next second's emails read here are never logged twice.
       */
      async function readBusySecond(at: number): Promise<MailListing> {
        const listed = await listGmailIds(get, at, at + 2000, GMAIL_BUSY_SECOND_PAGES);
        // Newest first, so a cut-off listing lacks the oldest: stop here rather than move past emails never read.
        if (listed.cutOff) throw new Error("Too many emails in one second to list");
        const next = nextInBusySecond(listed.ids.reverse(), (id) => id, seen, at, since);
        const page = await readHeaders(next.batch);
        page.sort((a, b) => a.at.localeCompare(b.at));
        return { messages: page, readUntil: next.readUntil, seen: next.seen };
      }
    },
    async content(message) {
      const full = await get<{ payload?: GmailPart }>(`${GMAIL}/messages/${message.providerId}?format=full`);
      const found = { plain: null as string | null, html: null as string | null, files: [] as string[] };
      if (full.payload) walkGmailParts(full.payload, found);
      return { text: syncedText(found.plain, found.html), attachments: found.files };
    },
  };
}

interface GraphPerson {
  emailAddress?: { address?: string; name?: string };
}

const graphPerson = (p: GraphPerson | undefined): MailPerson | null => (p?.emailAddress?.address ? { address: p.emailAddress.address.toLowerCase(), name: p.emailAddress.name ?? "" } : null);

function outlookReader(accessToken: string): MailReader {
  const get = <T>(url: string, headers?: Record<string, string>) => getJson<T>("microsoft", accessToken, url, headers);
  return {
    async list(since, now, seen = []) {
      const start = Date.parse(since);
      const select = "id,subject,from,toRecipients,ccRecipients,internetMessageId,receivedDateTime,hasAttachments";
      type GraphMessage = { id: string; subject?: string; from?: GraphPerson; toRecipients?: GraphPerson[]; ccRecipients?: GraphPerson[]; internetMessageId?: string; receivedDateTime: string; hasAttachments?: boolean };
      type GraphPage = { value: GraphMessage[]; "@odata.nextLink"?: string };
      const toListed = (m: GraphMessage): ListedMessage => ({
        providerId: m.id,
        messageId: m.internetMessageId || `graph:${m.id}`,
        at: new Date(m.receivedDateTime).toISOString(),
        subject: m.subject ?? "",
        from: graphPerson(m.from),
        to: (m.toRecipients ?? []).flatMap((p) => graphPerson(p) ?? []),
        cc: (m.ccRecipients ?? []).flatMap((p) => graphPerson(p) ?? []),
        hasAttachments: Boolean(m.hasAttachments),
      });
      if (seen.length > 0) {
        // Inside a second with more emails than one run reads: the whole second is listed, page by page.
        const end = new Date(nextSecond(start)).toISOString();
        const filter = encodeURIComponent(`receivedDateTime ge ${since} and receivedDateTime lt ${end} and isDraft eq false`);
        // Pages follow Microsoft's next link, as its docs require, and only while it stays on the Graph API: the
        // access token goes with every request.
        const listSecond = async (fields: string) => {
          const listed: GraphMessage[] = [];
          let url: string | undefined = `${GRAPH}/me/messages?$filter=${filter}&$orderby=receivedDateTime asc&$top=${GRAPH_PAGE}&$select=${fields}`;
          for (let page = 0; url; page++) {
            if (page === GRAPH_BUSY_SECOND_PAGES) throw new Error("Too many emails in one second to list");
            const body: GraphPage = await get<GraphPage>(url);
            listed.push(...body.value);
            const nextLink = body["@odata.nextLink"];
            if (nextLink && !nextLink.startsWith(`${GRAPH}/`)) throw new Error("Unexpected next page link from Microsoft");
            url = nextLink;
          }
          return listed;
        };
        const inSecond = await listSecond(select);
        // Microsoft pages by position, so an email deleted while the pages are listed can shift one out of view.
        // The second is left only once a second listing finds exactly the same emails; otherwise the next run reads
        // it again (the ids already read keep anything from being logged twice).
        // Exactly the same ids both ways, and no id twice in either: a repeated id means the pages shifted too.
        const firstIds = new Set(inSecond.map((m) => m.id));
        const again = await listSecond("id");
        const againIds = new Set(again.map((m) => m.id));
        const complete = firstIds.size === inSecond.length && againIds.size === again.length && againIds.size === firstIds.size && [...againIds].every((id) => firstIds.has(id));
        const next = nextInBusySecond(inSecond, (m) => m.id, seen, start, since, complete);
        return { messages: next.batch.map(toListed), readUntil: next.readUntil, seen: next.seen };
      }
      const filter = encodeURIComponent(`receivedDateTime ge ${since} and isDraft eq false`);
      const page = await get<GraphPage>(`${GRAPH}/me/messages?$filter=${filter}&$orderby=receivedDateTime asc&$top=${MESSAGES_PER_RUN}&$select=${select}`);
      const messages = page.value.map(toListed);
      const more = Boolean(page["@odata.nextLink"]) || page.value.length === MESSAGES_PER_RUN;
      const lastAt = messages.length ? Date.parse(messages.at(-1)!.at) : start;
      // A full page all at the second the read starts: the next runs read the rest of that second, page by page.
      if (more && lastAt <= start) return { messages, readUntil: since, seen: messages.map((m) => m.providerId) };
      const readUntil = more ? new Date(lastAt).toISOString() : caughtUpTo(since, now.getTime(), now);
      return { messages, readUntil, seen: [] };
    },
    async content(message) {
      // uniqueBody is the new part of a reply, without the quoted thread, as text.
      const m = await get<{ uniqueBody?: { content?: string }; body?: { content?: string } }>(`${GRAPH}/me/messages/${message.providerId}?$select=uniqueBody,body`, { Prefer: 'outlook.body-content-type="text"' });
      const files = message.hasAttachments ? (await get<{ value: { name: string }[] }>(`${GRAPH}/me/messages/${message.providerId}/attachments?$select=name`)).value.map((a) => a.name) : [];
      return { text: syncedText(m.uniqueBody?.content || m.body?.content || "", null), attachments: files };
    },
  };
}
