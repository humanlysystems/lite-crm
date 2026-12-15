import { type FormEvent, useState } from "react";
import { type MailProvider, type MailboxState, PROVIDER_LABEL, PROVIDER_MARK, STATE_LABEL } from "../lib/email-sync";

// Pieces Your profile › Email and Settings › Email sync both draw (mock email-sync, frames 1, 2 and 5).

/** The provider's square letter mark, beside a mailbox or inside a Connect button (`small`). */
export function ProviderMark({ provider, small }: { provider: MailProvider; small?: boolean }) {
  return (
    <span className={small ? "provider-mark small" : "provider-mark"} aria-hidden="true">
      {PROVIDER_MARK[provider]}
    </span>
  );
}

/** On, Paused or Stopped: a dot with its word, never colour alone. */
export function MailboxStatus({ state }: { state: MailboxState }) {
  return <span className={`status mail-${state}`}>{STATE_LABEL[state]}</span>;
}

/** A mailbox's address in bold with its line under it, the mark at the left. */
export function MailboxName({ provider, title, line }: { provider: MailProvider; title: string; line: string }) {
  return (
    <span className="grow">
      <span className="mailbox">
        <ProviderMark provider={provider} />
        <span className="mailbox-text">
          <b title={`${title} (${PROVIDER_LABEL[provider]})`}>{title}</b>
          <span>{line}</span>
        </span>
      </span>
    </span>
  );
}

/**
 * "Don't log mail with": type an address or domain and press Enter; each entry is a chip with ×. `onSave` gets the
 * whole new list; the server says when an entry is neither an address nor a domain.
 */
export function ExclusionList({ entries, placeholder, fixed, onSave }: { entries: string[]; placeholder: string; fixed?: string; onSave: (next: string[]) => void }) {
  const [draft, setDraft] = useState("");

  function add(event: FormEvent) {
    event.preventDefault();
    const entry = draft.trim().toLowerCase();
    if (!entry) return;
    setDraft("");
    if (!entries.includes(entry)) onSave([...entries, entry]);
  }

  return (
    <form onSubmit={add}>
      <label className="dlg-field exclusion-field">
        Don't log mail with
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={placeholder} maxLength={254} />
      </label>
      {(fixed || entries.length > 0) && (
        <div className="chip-list">
          {fixed && <span className="pill">{fixed} (your domain)</span>}
          {entries.map((entry) => (
            <span className="pill" key={entry}>
              {entry}
              <button type="button" className="pill-x" aria-label={`Remove ${entry}`} onClick={() => onSave(entries.filter((e) => e !== entry))}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </form>
  );
}
