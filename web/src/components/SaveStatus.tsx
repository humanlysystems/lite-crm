import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";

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
  // Several saves can overlap (a switch flipped twice quickly): Saved only shows once the last one lands.
  const pending = useRef(0);
  // Bumped by reset (the person moved to another page): saves started before it no longer touch the indicator.
  const generation = useRef(0);

  const track = useCallback(<T,>(work: Promise<T>): Promise<T> => {
    const startedIn = generation.current;
    pending.current += 1;
    setState("saving");
    const settle = (next: SaveState) => {
      if (startedIn !== generation.current) return;
      pending.current -= 1;
      if (pending.current === 0) setState(next);
    };
    work.then(
      () => settle("saved"),
      () => settle("idle"),
    );
    return work;
  }, []);

  const reset = useCallback(() => {
    generation.current += 1;
    pending.current = 0;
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
