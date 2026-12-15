import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ExclusionList, MailboxName, MailboxStatus, ProviderMark } from "../../components/MailboxBits";
import { Sheet } from "../../components/Sheet";
import { api } from "../../lib/api";
import { type MailProvider, type Mailbox, PROVIDER_LABEL, mailboxLine } from "../../lib/email-sync";
import { EmptyRow, FaintNote, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface MyMailbox {
  providers: Record<MailProvider, boolean>;
  mailbox: Mailbox | null;
}

/** What the provider's redirect back here said went wrong (src/routes/email-sync.ts, backToProfile). */
const RETURN_ERRORS: Record<string, string> = {
  expired: "The sign-in took too long or was started in another tab. Try again.",
  denied: "Access wasn't given, so no mailbox was connected.",
  failed: "The mailbox didn't finish connecting. Try again.",
};

/** Reads ?connected / ?error once, then takes them off the address so a reload doesn't show them again. */
function useReturnMessage(): string {
  const [message] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("error") ? (RETURN_ERRORS[params.get("error")!] ?? RETURN_ERRORS.failed!) : "";
  });
  useEffect(() => {
    if (window.location.search) window.history.replaceState(window.history.state, "", window.location.pathname);
  }, []);
  return message;
}

/** Your profile › Email (mock email-sync, frames 1 to 3): connect one's own work mailbox, pause it, or disconnect it. */
export function ProfileEmailSync() {
  const [data, setData] = useState<MyMailbox | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const returnError = useReturnMessage();

  const load = useCallback(async () => setData(await api<MyMailbox>("GET", "/api/email-sync/me")), []);
  const { run, errorNote, setError } = usePaneActions(load);
  useLoadOnOpen(run);
  useEffect(() => setError(returnError), [returnError, setError]);

  // Leaves for the provider's own sign-in page; it sends the person back to this tab.
  const connect = (provider: MailProvider) =>
    run(async () => window.location.assign((await api<{ url: string }>("POST", "/api/email-sync/connect", { provider })).url), { quiet: true });

  if (!data) return errorNote;
  const ready = (Object.keys(data.providers) as MailProvider[]).filter((p) => data.providers[p]);
  const mailbox = data.mailbox;

  if (!mailbox && ready.length === 0) {
    return (
      <>
        {errorNote}
        <div className="list">
          <EmptyRow>Email sync isn't set up yet. An Admin turns it on in Settings › Email sync.</EmptyRow>
        </div>
      </>
    );
  }

  if (!mailbox) {
    return (
      <>
        <p>Connect your work mailbox and the emails you send to and get from your leads and contacts are added to their timelines. Nothing else is copied.</p>
        {errorNote}
        <div className="connect-row">
          {ready.map((p) => (
            <button key={p} className="btn" type="button" onClick={() => void connect(p)}>
              <ProviderMark provider={p} small />
              Connect {PROVIDER_LABEL[p]}
            </button>
          ))}
        </div>
        <ul className="facts">
          <li>Only emails with an address that's already a lead or contact. Mail with anyone else stays in your mailbox.</li>
          <li>From 30 days before you connect, then every 5 minutes.</li>
          <li>Read only. Lite CRM can't send, delete or change your mail.</li>
          <li>Anyone who can open the lead or contact can read the email.</li>
        </ul>
      </>
    );
  }

  const setState = (state: "on" | "paused") => run(() => api("PATCH", "/api/email-sync/me", { state }));
  return (
    <>
      {errorNote}
      <div className="list">
        <div className="item">
          <MailboxName provider={mailbox.provider} title={mailbox.address} line={mailboxLine(mailbox)} />
          <MailboxStatus state={mailbox.state} />
          {mailbox.state === "stopped" ? (
            <button className="btn primary" type="button" onClick={() => void connect(mailbox.provider)}>
              Connect again
            </button>
          ) : (
            <>
              <button className="btn quiet" type="button" onClick={() => void setState(mailbox.state === "on" ? "paused" : "on")}>
                {mailbox.state === "on" ? "Pause" : "Resume"}
              </button>
              <button className="btn quiet" type="button" onClick={() => setDisconnecting(true)}>
                Disconnect
              </button>
            </>
          )}
        </div>
      </div>
      <div className="exclusions">
        <ExclusionList entries={mailbox.excluded} placeholder="Address or domain, like gmail.com" onSave={(excluded) => void run(() => api("PUT", "/api/email-sync/me/excluded", { excluded }))} />
        <FaintNote>Emails already logged stay until you remove them from the timeline.</FaintNote>
      </div>
      <DisconnectSheet
        mailbox={disconnecting ? mailbox : null}
        onClose={() => setDisconnecting(false)}
        onDisconnect={(remove) =>
          void run(async () => {
            setDisconnecting(false);
            await api("POST", "/api/email-sync/me/disconnect", { remove });
          })
        }
      />
    </>
  );
}

/** Frame 3: keep the logged emails (the default) or remove them all. */
function DisconnectSheet({ mailbox, onClose, onDisconnect }: { mailbox: Mailbox | null; onClose: () => void; onDisconnect: (remove: boolean) => void }) {
  const [remove, setRemove] = useState(false);
  useEffect(() => setRemove(false), [mailbox]);
  const count = mailbox?.loggedCount ?? 0;

  function submit(event: FormEvent) {
    event.preventDefault();
    onDisconnect(remove);
  }

  return (
    <Sheet open={mailbox !== null} title={`Disconnect ${mailbox?.address ?? ""}?`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="radio-stack">
          <label>
            <input type="radio" name="keep" checked={!remove} onChange={() => setRemove(false)} />
            <span>
              Keep the {count} {count === 1 ? "email" : "emails"} on the timelines
              <span className="muted">They stay where they are, marked as from your {mailbox ? PROVIDER_LABEL[mailbox.provider] : ""}.</span>
            </span>
          </label>
          <label>
            <input type="radio" name="keep" checked={remove} onChange={() => setRemove(true)} />
            <span>
              Remove them
              <span className="muted">Every email this mailbox added comes off the timelines. This can't be undone.</span>
            </span>
          </label>
        </div>
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn danger" type="submit">
            Disconnect
          </button>
        </div>
      </form>
    </Sheet>
  );
}
