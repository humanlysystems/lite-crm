import { type ReactNode, createContext, useCallback, useContext, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { Icon } from "../../components/Icon";
import { type SaveState, SaveStatus, useSaveTracker } from "../../components/SaveStatus";
import { Sheet } from "../../components/Sheet";
import { errorMessage } from "../../lib/errors";
import { Link } from "../../lib/router";

// The few shapes every settings pane repeats, drawn the way the approved mocks draw them (M:1806-1814 and
// settings-regroup.html): the page's title, save status and main action in one head with its tabs below,
// quiet "+ Add …" buttons on section titles, "Default" radios, faint footnotes, empty lists as one faint row, and a sheet (never window.confirm) before anything destructive.

/** One tab of a Settings page as the shell hands it to PaneHead: its label and its own URL. */
export interface PaneTabLink {
  label: string;
  path: string;
}

/**
 * What the Settings shell knows about the open page (settings-regroup mock): the page's title, the tabs this
 * person can open on it, and the save indicator's state. Panes render PaneHead and get all three.
 */
export interface SettingsPageInfo {
  title: string;
  tabs: PaneTabLink[];
  currentPath: string;
  saveState: SaveState;
}

export const SettingsPageContext = createContext<SettingsPageInfo | null>(null);

/**
 * A page's title with Saving… / Saved and its main action at the right, then its tabs (one URL each). Every
 * tab of a page draws the same head, so the title and the tabs stay put while the content below changes.
 * `title` is only a fallback for a pane rendered outside the Settings shell.
 */
export function PaneHead({ title, children }: { title?: string; children?: ReactNode }) {
  const page = useContext(SettingsPageContext);
  const tabs = page?.tabs ?? [];
  return (
    <>
      <div className="pane-head">
        <h3>{page?.title ?? title}</h3>
        {page && <SaveStatus state={page.saveState} />}
        {children}
      </div>
      {tabs.length > 1 ? (
        <nav className="tabs-inline" aria-label={`${page?.title ?? ""} tabs`}>
          {tabs.map((t) => (
            <Link key={t.path} to={t.path} aria-current={t.path === page?.currentPath ? "page" : undefined}>
              {t.label}
            </Link>
          ))}
        </nav>
      ) : (
        // The mock leaves the same 14px under a page with one tab, where the tab row would be.
        <div className="tabs-gap" />
      )}
    </>
  );
}

/** The primary "+ Invite person" / "+ Add website" button that sits in PaneHead. */
export function PrimaryAdd({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button className="btn primary" type="button" onClick={onClick} disabled={disabled}>
      <Icon name="plus" />
      {label}
    </button>
  );
}

/** A section heading inside a pane; `onAdd` adds the mock's quiet 26px "+ label" button at its right. */
export function SectionTitle({ children, addLabel, onAdd }: { children: ReactNode; addLabel?: string; onAdd?: () => void }) {
  return (
    <p className="section-title">
      {children}
      {addLabel && onAdd && (
        <>
          <span className="grow" />
          <button className="btn quiet" type="button" onClick={onAdd}>
            <Icon name="plus" />
            {addLabel}
          </button>
        </>
      )}
    </p>
  );
}

/** The faint .78rem line under a list. `gap` when the next section follows straight after. */
export function FaintNote({ children, gap }: { children: ReactNode; gap?: boolean }) {
  return <p className={gap ? "note gap" : "note"}>{children}</p>;
}

/** An empty list is one faint row in the list itself, not a separate empty state. */
export function EmptyRow({ children }: { children: ReactNode }) {
  return (
    <div className="item empty-row">
      <span className="grow">{children}</span>
    </div>
  );
}

/** "Every Default in settings looks and works like Currencies: one radio per row" (M:1806). */
export function DefaultPick({
  group,
  checked,
  onPick,
  label = "Default",
  disabled,
}: {
  group: string;
  checked: boolean;
  onPick: () => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <label className="pill defpick">
      <input type="radio" name={group} checked={checked} disabled={disabled} onChange={onPick} />
      {label}
    </label>
  );
}

/** Ask before a destructive change. The danger button names the action, as the mock's sheets do. */
export function ConfirmSheet({
  open,
  title,
  sub,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  sub: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Sheet open={open} title={title} sub={sub} onClose={onClose}>
      <div className="dlg-actions">
        <button className="btn" type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn danger"
          type="button"
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </Sheet>
  );
}

/** Cancel + a primary submit, at the foot of a sheet's form. */
export function SheetActions({ submitLabel, onCancel, disabled }: { submitLabel: string; onCancel: () => void; disabled?: boolean }) {
  return (
    <div className="dlg-actions">
      <button className="btn" type="button" onClick={onCancel}>
        Cancel
      </button>
      <button className="btn primary" type="submit" disabled={disabled}>
        {submitLabel}
      </button>
    </div>
  );
}

/**
 * The pane's error line plus `run`, which clears it, does the change, shows any failure, and then reloads
 * either way, so a refused change snaps back to what the server holds.
 */
export function usePaneActions(reload: () => Promise<unknown>) {
  const [error, setError] = useState("");
  const { track } = useSaveTracker();
  const run = useCallback(
    async (action: () => Promise<unknown>, options: RunOptions = {}): Promise<boolean> => {
      setError("");
      let ok = true;
      try {
        // A change shows Saving… then Saved in the page head; a plain (re)load shows nothing.
        await (options.quiet ? action() : track(action()));
      } catch (e) {
        setError(errorMessage(e));
        ok = false;
      }
      try {
        await reload();
      } catch (e) {
        // Keep the change's own error if it had one: it says more than the reload's.
        if (ok) setError(errorMessage(e));
      }
      return ok;
    },
    [reload, track],
  );
  return { error, setError, run, errorNote: <ErrorNote message={error} /> };
}

export interface RunOptions {
  /** A load, not a change: no Saving… / Saved. */
  quiet?: boolean;
}

/** What panes pass down to their sections: usePaneActions' `run`. */
export type PaneRun = (action: () => Promise<unknown>, options?: RunOptions) => Promise<boolean>;

/** Loads a pane's data once on open, through `run`, so a failed load shows on the error line. */
export function useLoadOnOpen(run: PaneRun) {
  useEffect(() => {
    void run(async () => undefined, { quiet: true });
  }, [run]);
}

/** "https://paypal.me/acme" → "paypal.me/acme", as the mock prints links. */
export const withoutScheme = (url: string) => url.replace(/^https?:\/\//, "");
