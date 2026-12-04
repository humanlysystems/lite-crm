import { useState } from "react";
import { ApiError, api } from "../../lib/api";
import type { RecordKind } from "../../lib/crm";
import { errorMessage } from "../../lib/errors";

const PATH: Record<RecordKind, string> = { lead: "/api/leads", contact: "/api/contacts", company: "/api/companies", deal: "/api/deals" };

/**
 * Owner change, archive and restore for a contact or company panel. Every write sends the version the
 * panel showed; a 409 means someone saved first, so the panel reloads to show their version.
 */
export function useRecordActions<T extends { id: string; version: number }>(kind: RecordKind, reload: () => Promise<void>, onChanged: (row: T) => void) {
  const [error, setError] = useState("");

  async function run(write: () => Promise<unknown>) {
    setError("");
    try {
      const result = (await write()) as Record<string, T | undefined>;
      const row = result?.[kind];
      if (row) onChanged(row);
    } catch (e) {
      setError(errorMessage(e));
      if (!(e instanceof ApiError && e.status === 409)) return;
    }
    await reload();
  }

  return {
    error,
    setOwner: (record: T, ownerId: string | null) => run(() => api("PATCH", `${PATH[kind]}/${record.id}`, { ownerId, version: record.version })),
    archive: (record: T) => run(() => api("POST", `${PATH[kind]}/${record.id}/archive`, { version: record.version })),
    restore: (record: T) => run(() => api("POST", `${PATH[kind]}/${record.id}/restore`, { version: record.version })),
  };
}

export function ActionError({ error }: { error: string }) {
  if (!error) return null;
  return (
    <p className="err" role="alert" style={{ marginTop: -10, marginBottom: 14 }}>
      {error}
    </p>
  );
}
