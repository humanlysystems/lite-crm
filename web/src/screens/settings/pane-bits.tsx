import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ErrorNote } from "../../components/ErrorNote";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { errorMessage } from "../../lib/errors";

// The few shapes every settings pane repeats, drawn the way the approved mock draws them (M:1806-1814):
// a pane's main action beside its title, quiet "+ Add …" buttons on section titles, "Default" radios,
// faint footnotes, empty lists as one faint row, and a sheet (never window.confirm) before anything destructive.

/** A pane's title, with its main action beside it so it's in the same place on every pane. */
export function PaneHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="pane-head">
      <h3>{title}</h3>
      {children}
    </div>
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
export function DefaultPick({ group, checked, onPick, label = "Default", disabled }: { group: string; checked: boolean; onPick: () => void; label?: string; disabled?: boolean }) {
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
  const run = useCallback(
    async (action: () => Promise<unknown>): Promise<boolean> => {
      setError("");
      let ok = true;
      try {
        await action();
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
    [reload],
  );
  return { error, setError, run, errorNote: <ErrorNote message={error} /> };
}

/** Loads a pane's data once on open, through `run`, so a failed load shows on the error line. */
export function useLoadOnOpen(run: (action: () => Promise<unknown>) => Promise<boolean>) {
  useEffect(() => {
    void run(async () => undefined);
  }, [run]);
}

/** "https://paypal.me/acme" → "paypal.me/acme", as the mock prints links. */
export const withoutScheme = (url: string) => url.replace(/^https?:\/\//, "");
