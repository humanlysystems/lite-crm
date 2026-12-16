import { type FormEvent, useCallback, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { api, downloadFile } from "../../lib/api";
import {
  type Backup,
  type BackupsPage,
  KEEP_DAYS_CHOICES,
  announceRestoring,
  backupLine,
  backupWhen,
  backupWhenInSentence,
  restoreResultLine,
  restoreTitle,
} from "../../lib/backups";
import { errorMessage } from "../../lib/errors";
import { EmptyRow, PaneHead } from "./pane-bits";

/** Rows shown before Show more (mock backups, frame 1). */
const FIRST_ROWS = 5;

/** How often the page asks again while a backup or restore runs. */
const BUSY_POLL_MS = 2000;

/** "3:00 AM": when the nightly backup runs, in the workspace's own time. */
const nightlyClock = (page: BackupsPage) =>
  new Date(Date.UTC(2026, 0, 1, page.nightlyHour)).toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" });

/** Settings › Backups (mock backups). Admins only. */
export function BackupsPane() {
  const [page, setPage] = useState<BackupsPage | null>(null);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const [starting, setStarting] = useState(false);
  const { track } = useSaveTracker();

  const reload = useCallback(async () => {
    try {
      setPage(await api<BackupsPage>("GET", "/api/backups"));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // While a backup or restore runs, ask again until it finishes, so Backing up… and the list follow it.
  const busy = starting || (page?.busy ?? false);
  useEffect(() => {
    if (!page?.busy) return;
    const timer = window.setTimeout(() => void reload(), BUSY_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [page, reload]);

  async function backUpNow() {
    setError("");
    setStarting(true);
    try {
      await api("POST", "/api/backups");
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStarting(false);
    }
  }

  async function saveKeepDays(keepDays: number) {
    setError("");
    try {
      await track(api("PUT", "/api/backups/settings", { keepDays }));
      await reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const backups = page?.backups ?? [];
  // A restore also holds the lock; the button then stays off but keeps its name.
  const backingUp = starting || backups.some((b) => b.status === "running");
  const shown = showAll ? backups : backups.slice(0, FIRST_ROWS);
  return (
    <div className="pane">
      <PaneHead>
        <button className="btn primary" type="button" disabled={!page || busy} onClick={() => void backUpNow()}>
          {backingUp ? "Backing up…" : "Back up now"}
        </button>
      </PaneHead>
      {page && (
        <p>
          A copy of every record, setting and person in the CRM, made every night at {nightlyClock(page)} ({page.timeZone}). Restore one to undo a mistake, or download one to keep a
          copy of your own. Files and PDFs are not in the backup: they stay in your storage as they are. Each backup, download and restore is in the audit log.
        </p>
      )}
      <ErrorNote message={error} />
      {page && (
        <>
          <div className="field-row">
            <label htmlFor="backup-keep">Keep backups for</label>
            <select id="backup-keep" value={page.keepDays} onChange={(e) => void saveKeepDays(Number(e.target.value))}>
              {KEEP_DAYS_CHOICES.map((d) => (
                <option key={d} value={d}>
                  {d} days
                </option>
              ))}
            </select>
          </div>
          {page.lastRestore && (
            <div className="list gap">
              <div className="item">
                <span className="grow">
                  <b>
                    {/* A restore that failed after its data went back (erasing again) still restored the backup. */}
                    {page.lastRestore.status === "done" || page.lastRestore.detail.backupCreatedAt
                      ? `Restored the backup from ${page.lastRestore.backupCreatedAt ? backupWhenInSentence(page.lastRestore.backupCreatedAt, page.timeZone) : "an earlier moment"}`
                      : "The restore didn't finish"}
                  </b>
                  <span>{restoreResultLine(page.lastRestore, page.timeZone)}</span>
                </span>
              </div>
            </div>
          )}
          <div className="list">
            {backups.length === 0 && <EmptyRow>No backups yet. The first runs tonight at {nightlyClock(page)}.</EmptyRow>}
            {shown.map((b) => (
              <BackupItem key={b.id} backup={b} timeZone={page.timeZone} busy={busy} onRestore={() => setRestoring(b)} onDownloadError={setError} />
            ))}
          </div>
          {!showAll && backups.length > FIRST_ROWS && (
            <div className="list-foot more-row">
              <span className="faint">
                {FIRST_ROWS} of {backups.length}
              </span>
              <button className="btn quiet" type="button" onClick={() => setShowAll(true)}>
                Show more
              </button>
            </div>
          )}
        </>
      )}
      {page && restoring && (
        <RestoreSheet
          backup={restoring}
          timeZone={page.timeZone}
          onClose={() => setRestoring(null)}
          onStarted={() => {
            setRestoring(null);
            announceRestoring();
            void reload();
          }}
        />
      )}
    </div>
  );
}

function BackupItem({ backup, timeZone, busy, onRestore, onDownloadError }: { backup: Backup; timeZone: string; busy: boolean; onRestore: () => void; onDownloadError: (message: string) => void }) {
  const when = backupWhen(backup.createdAt, timeZone);
  return (
    <div className="item">
      <span className="grow">
        <b>{when}</b>
        <span>{backupLine(backup)}</span>
      </span>
      {backup.status === "done" && (
        <>
          <a
            className="btn"
            href={`/api/backups/${backup.id}/download`}
            download
            aria-label={`Download the backup from ${when}`}
            onClick={(event) => {
              // Fetched rather than followed, so "sign in again" shows here instead of downloading as a file.
              event.preventDefault();
              downloadFile(`/api/backups/${backup.id}/download`).catch((e: unknown) => onDownloadError(errorMessage(e)));
            }}
          >
            Download
          </a>
          <button className="btn quiet" type="button" disabled={busy} aria-label={`Restore the backup from ${when}`} onClick={onRestore}>
            Restore
          </button>
        </>
      )}
    </div>
  );
}

/** Frame 2: the confirm sheet, with "restore" typed to turn on the button. */
function RestoreSheet({ backup, timeZone, onClose, onStarted }: { backup: Backup; timeZone: string; onClose: () => void; onStarted: () => void }) {
  const [changed, setChanged] = useState<number | null>(null);
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const matches = confirm.trim().toLowerCase() === "restore";

  useEffect(() => {
    api<{ changed: number }>("GET", `/api/backups/${backup.id}/preview`).then(
      (r) => setChanged(r.changed),
      () => setChanged(null),
    );
  }, [backup.id]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!matches || sending) return;
    setError("");
    setSending(true);
    try {
      await api("POST", `/api/backups/${backup.id}/restore`, { confirm });
      onStarted();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  const lost = changed ? `, including ${changed.toLocaleString("en-US")} new or changed ${changed === 1 ? "record" : "records"}` : "";
  return (
    <Sheet
      open
      title={restoreTitle(backup.createdAt, timeZone)}
      sub={`Every record and setting goes back to how it was then. Changes anyone made since are lost${lost}. People and their sign-ins stay as they are now.`}
      onClose={onClose}
    >
      <p className="sub">The CRM backs itself up first, so you can undo this by restoring that copy.</p>
      <form onSubmit={(e) => void submit(e)}>
        <label className="dlg-field">
          Type “restore” to confirm
          <input autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        <ErrorNote message={error} />
        <div className="dlg-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn danger" type="submit" disabled={!matches || sending}>
            Restore
          </button>
        </div>
      </form>
    </Sheet>
  );
}
