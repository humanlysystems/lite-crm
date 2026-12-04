import { type DependencyList, useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "./errors";

export interface Loaded<T> {
  data: T | null;
  error: string;
  reload: () => Promise<void>;
  setData: (next: T) => void;
}

/**
 * Loads once per change of `deps` and drops answers that arrive after a newer request started,
 * so clicking quickly through a list never shows the wrong record.
 */
export function useLoad<T>(load: () => Promise<T>, deps: DependencyList): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const latest = useRef(0);

  // `deps` stand in for what `load` reads; callers pass the ids and filters their loader uses.
  const run = useCallback(load, deps);

  const reload = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const result = await run();
      if (ticket === latest.current) {
        setData(result);
        setError("");
      }
    } catch (e) {
      if (ticket === latest.current) setError(errorMessage(e));
    }
  }, [run]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, error, reload, setData };
}
