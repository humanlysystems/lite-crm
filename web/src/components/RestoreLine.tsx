import { useCallback, useEffect, useRef, useState } from "react";
import { type RunningRestore, backupWhenInSentence, fetchRestoreStatus, listenForRestoring } from "../lib/backups";
import { Icon } from "./Icon";

/** How often every signed-in screen asks whether a restore is running, and how often while one is. */
const IDLE_POLL_MS = 60_000;
const RESTORING_POLL_MS = 5000;

/**
 * The line above every screen while a backup is restored (mock backups, frame 4). The CRM is read-only meanwhile:
 * the server refuses changes, and the toolbar's main buttons are dimmed. When the restore finishes, the page
 * reloads, so every open list shows the restored records.
 */
export function RestoreLine() {
  const [status, setStatus] = useState<{ restoring: RunningRestore; timeZone: string } | null>(null);
  const wasRestoring = useRef(false);

  const check = useCallback(async () => {
    const answer = await fetchRestoreStatus();
    // No answer (offline, signed out): keep what is shown; the next check asks again.
    if (!answer) return;
    if (wasRestoring.current && !answer.restoring) window.location.reload();
    wasRestoring.current = answer.restoring !== null;
    setStatus(answer.restoring ? { restoring: answer.restoring, timeZone: answer.timeZone } : null);
  }, []);

  useEffect(() => {
    void check();
    return listenForRestoring(() => void check());
  }, [check]);

  const restoring = status !== null;
  useEffect(() => {
    const timer = window.setInterval(() => void check(), restoring ? RESTORING_POLL_MS : IDLE_POLL_MS);
    document.body.classList.toggle("restoring", restoring);
    return () => window.clearInterval(timer);
  }, [check, restoring]);

  if (!status) return null;
  const { restoring: r, timeZone } = status;
  const from = r.backupCreatedAt ? `the backup from ${backupWhenInSentence(r.backupCreatedAt, timeZone)}` : "a backup";
  return (
    <div className="notice restore-line" role="status">
      <Icon name="clock" />
      <span>
        {r.byName || "An Admin"} is restoring {from}. Changes are paused until it finishes, usually in about a minute.
      </span>
    </div>
  );
}
