import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { SaveGroup } from "../lib/save-group";

// One save indicator for every screen that saves as you go: an orange "Saving…" while a change is on its way,
// then a green "Saved", at the top right of the page head or toolbar (as the approved settings mock draws it).
// Failures never show here: each screen keeps showing its own error where it did before.

export type SaveState = "idle" | "saving" | "saved";

export interface SaveTracker {
  /** Shows Saving… until `work` settles, then Saved (or nothing, if it failed). Returns `work` unchanged. */
  track: <T>(work: Promise<T>) => Promise<T>;
}

/** Owns one indicator's state. `track` is stable for the life of the component, so it is safe in effect deps. */
export function useSaveState(): SaveTracker & { state: SaveState; reset: () => void } {
  const [state, setState] = useState<SaveState>("idle");
  // Overlapping saves settle together, and Saved shows only if none of them failed (see SaveGroup).
  const group = useRef(new SaveGroup());

  const track = useCallback(<T,>(work: Promise<T>): Promise<T> => {
    const settle = group.current.start();
    setState("saving");
    const show = (settled: ReturnType<typeof settle>) => {
      // A failed group shows nothing here: the screen shows its own error.
      if (settled !== null) setState(settled === "saved" ? "saved" : "idle");
    };
    work.then(
      () => show(settle(true)),
      () => show(settle(false)),
    );
    return work;
  }, []);

  const reset = useCallback(() => {
    group.current.reset();
    setState("idle");
  }, []);

  return { state, track, reset };
}

const passThrough: SaveTracker = { track: (work) => work };

/** Where a screen's autosaving parts report to. Without a provider, tracking does nothing. */
export const SaveTrackerContext = createContext<SaveTracker>(passThrough);

/** For the parts of a screen that save: report each save to the screen's indicator. */
export function useSaveTracker(): SaveTracker {
  return useContext(SaveTrackerContext);
}

/** A stable context value from an owner's `track`, so consumers' callbacks don't change on every state change. */
export function useTrackerValue(track: SaveTracker["track"]): SaveTracker {
  return useMemo(() => ({ track }), [track]);
}

/**
 * The indicator itself. The live region is always mounted (a region that appears with its text is often not
 * announced), and only its content changes.
 */
export function SaveStatus({ state }: { state: SaveState }) {
  return (
    <span className="save-status" aria-live="polite">
      {state === "saving" && <span className="status wait">Saving…</span>}
      {state === "saved" && <span className="status done">Saved</span>}
    </span>
  );
}
