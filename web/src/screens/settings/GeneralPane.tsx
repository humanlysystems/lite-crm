import { useCallback, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { PaneHead, useLoadOnOpen, usePaneActions } from "./pane-bits";

interface General {
  companyName: string;
  timeZone: string;
  ownRecordsOnly: boolean;
  relatedRecordsOfOthers: "hidden" | "visible";
}

type Visibility = Pick<General, "ownRecordsOnly" | "relatedRecordsOfOthers">;

/** Every IANA zone the browser knows, with the saved one kept even if this browser doesn't list it. */
function zoneList(saved: string): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return [...new Set(["UTC", saved, ...zones])];
}

/**
 * Settings › General › Regional (Admin): the company name and time zone, as field rows in a list that save
 * as you leave them (settings-regroup mock).
 */
export function RegionalTab({ onCompanySaved }: { onCompanySaved?: (name: string) => void }) {
  const [general, setGeneral] = useState<General | null>(null);
  const [name, setName] = useState("");

  const load = useCallback(async () => {
    const g = await api<General>("GET", "/api/settings/general");
    setGeneral(g);
    setName(g.companyName);
  }, []);
  const { run, errorNote, setError } = usePaneActions(load);
  useLoadOnOpen(run);

  const zones = useMemo(() => zoneList(general?.timeZone ?? "UTC"), [general?.timeZone]);

  function saveName() {
    const trimmed = name.trim();
    if (!general || trimmed === general.companyName) return;
    if (!trimmed) return setError("Enter your company's name.");
    void run(async () => {
      await api("PUT", "/api/settings/company", { name: trimmed });
      onCompanySaved?.(trimmed);
    });
  }

  return (
    <div className="pane">
      <PaneHead />
      <p>The workspace name shows in the sidebar and on emails. Dates and reminders follow the time zone.</p>
      {errorNote}
      {general && (
        <div className="list">
          <div className="field">
            <label htmlFor="company-name">Company name</label>
            <input
              id="company-name"
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => e.key === "Enter" && saveName()}
            />
          </div>
          <div className="field">
            <label htmlFor="time-zone">Time zone</label>
            <select id="time-zone" value={general.timeZone} onChange={(e) => void run(() => api("PUT", "/api/settings/general", { timeZone: e.target.value }))}>
              {zones.map((z) => (
                <option key={z} value={z}>
                  {z.replace(/_/g, " ")}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Settings › General › Visibility (Admin; was on People): whether Sales see only what they own, and whether a
 * rep's own pages show other reps' linked records.
 */
export function VisibilityTab() {
  const [visibility, setVisibility] = useState<Visibility | null>(null);

  const load = useCallback(async () => {
    const g = await api<General>("GET", "/api/settings/general");
    setVisibility({ ownRecordsOnly: g.ownRecordsOnly, relatedRecordsOfOthers: g.relatedRecordsOfOthers });
  }, []);
  const { run, errorNote } = usePaneActions(load);
  useLoadOnOpen(run);

  const putVisibility = (patch: Partial<Visibility>) => void run(() => api("PUT", "/api/settings/general", patch));

  return (
    <div className="pane">
      <PaneHead />
      <p>Who sees which leads, deals and contacts. Managers and Admins always see everything.</p>
      {errorNote}
      {visibility && (
        <div className="list">
          <label className="item">
            <span className="grow">
              <b>Sales see only records they own</b>
              <span>Off: everyone with access sees all leads and deals. Managers always see everything.</span>
            </span>
            <input
              type="checkbox"
              className="switch"
              checked={visibility.ownRecordsOnly}
              aria-label="Sales see only records they own"
              onChange={(e) => putVisibility({ ownRecordsOnly: e.target.checked })}
            />
          </label>
          {/* Always listed, as the mock; it only means something while the switch above is on. */}
          <div className="item">
            <span className="grow">
              <b>Other reps' records on a rep's own pages</b>
              <span>
                {visibility.ownRecordsOnly
                  ? "Hidden leaves them out. Visible shows them, but the rep still can't open or change them."
                  : "Applies once Sales see only records they own. Until then everyone sees everything."}
              </span>
            </span>
            <select
              className="inline"
              aria-label="Other reps' records on a rep's own pages"
              value={visibility.relatedRecordsOfOthers}
              disabled={!visibility.ownRecordsOnly}
              onChange={(e) => putVisibility({ relatedRecordsOfOthers: e.target.value as Visibility["relatedRecordsOfOthers"] })}
            >
              <option value="hidden">Hidden</option>
              <option value="visible">Visible</option>
            </select>
          </div>
        </div>
      )}
    </div>
  );
}
