import { useCallback, useState } from "react";
import { ExclusionList, MailboxName, MailboxStatus } from "../../components/MailboxBits";
import { api } from "../../lib/api";
import { type MailProvider, type Mailbox, PROVIDER_LABEL, mailboxLine } from "../../lib/email-sync";
import { ConfirmSheet, EmptyRow, PaneHead, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface SyncSettings {
  providers: Record<MailProvider, boolean>;
  domain: string;
  excluded: string[];
  mailboxes: (Mailbox & { userName: string })[];
}

const PROVIDER_ABOUT: Record<MailProvider, string> = { google: "Google Workspace and Gmail accounts.", microsoft: "Microsoft 365 work accounts." };
const SECRET_NAMES: Record<MailProvider, string> = { google: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET", microsoft: "MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET" };

/**
 * Settings › Email sync (mock email-sync, frame 5), Admin only: which providers are set up, the team's "Don't log
 * mail with" list, and everyone's mailboxes. An Admin can disconnect a mailbox but never reads one.
 */
export function EmailSyncPane() {
  const [data, setData] = useState<SyncSettings | null>(null);
  const [disconnecting, setDisconnecting] = useState<SyncSettings["mailboxes"][number] | null>(null);
  const load = useCallback(async () => setData(await api<SyncSettings>("GET", "/api/email-sync/settings")), []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  return (
    <div className="pane">
      <PaneHead />
      <p>People connect their own Gmail or Outlook in Your profile › Email. Emails with leads and contacts are then added to the timeline.</p>
      {errorNote}
      {data && (
        <>
          <p className="section-title">Providers</p>
          <div className="list">
            {(Object.keys(data.providers) as MailProvider[]).map((p) => (
              <div className="item" key={p}>
                <MailboxName provider={p} title={PROVIDER_LABEL[p]} line={data.providers[p] ? PROVIDER_ABOUT[p] : `${PROVIDER_ABOUT[p]} Add ${SECRET_NAMES[p]} when deploying.`} />
                <span className={`status ${data.providers[p] ? "mail-on" : "mail-paused"}`}>{data.providers[p] ? "Set up" : "Not set up"}</span>
              </div>
            ))}
          </div>

          <div className="exclusions">
            <ExclusionList entries={data.excluded} fixed={data.domain} placeholder="Address or domain, like payroll.example" onSave={(excluded) => void run(() => api("PUT", "/api/email-sync/settings", { excluded }))} />
          </div>

          <p className="section-title">Mailboxes</p>
          <div className="list">
            {data.mailboxes.length === 0 && <EmptyRow>No one has connected a mailbox yet.</EmptyRow>}
            {data.mailboxes.map((m) => (
              <div className="item" key={m.id}>
                <span className="grow">
                  <b>{m.userName || m.address}</b>
                  <span>
                    {m.address}, {mailboxLine(m, false)}
                  </span>
                </span>
                <MailboxStatus state={m.state} />
                <button className="btn quiet" type="button" aria-label={`Disconnect ${m.userName || m.address}`} onClick={() => setDisconnecting(m)}>
                  Disconnect
                </button>
              </div>
            ))}
          </div>
        </>
      )}
      <ConfirmSheet
        open={disconnecting !== null}
        title={`Disconnect ${disconnecting?.userName || disconnecting?.address || ""}'s mailbox?`}
        sub="Syncing stops and Lite CRM forgets the mailbox. The emails it logged stay on the timelines."
        confirmLabel="Disconnect"
        onClose={() => setDisconnecting(null)}
        onConfirm={() => void run(() => api("POST", `/api/email-sync/mailboxes/${disconnecting!.id}/disconnect`))}
      />
    </div>
  );
}
