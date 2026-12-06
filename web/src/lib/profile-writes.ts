import { useEffect } from "react";
import { errorMessage } from "./errors";

/**
 * The writes of one profile value (a person's name, view currency, email preference), shared by every mount of
 * its field. Leaving Profile for another tab and coming back mounts the field afresh while a save may still be on
 * its way, so the queue lives at module level:
 *
 * - Writes go one after another, and only the newest queued value is sent: the server ends on the last choice.
 * - Once the newest write settles, everyone is told what the server now holds (`saved`): the newest value if it
 *   landed, else the last one that did, else the value before the first write. An older write that landed is never
 *   hidden by a newer one that failed.
 * - A failure is reported to the fields mounted when it fails, never to one already unmounted.
 * - A remounted field puts every write still on its way into its own page's save status (useProfileWrites).
 *
 * Keyed by person and field: a save still on its way for someone who has since signed out never reaches the
 * field or the save status of whoever signed in after them, and the server refuses it (it names its person).
 */
export interface ProfileWrites<T> {
  chain: Promise<void>;
  newest: number;
  settled: number;
  /** What the server holds while writes are on its way; null when nothing is (the field then reads `me`). */
  saved: { value: T } | null;
  /** The newest queued value: what a field mounted meanwhile shows. */
  choice: T | undefined;
  /** Every write queued since nothing was last on its way, failed or not: a remount tracks them as one group. */
  outstanding: Promise<void>[];
  listeners: Set<(value: T) => void>;
  errorHandlers: Set<(message: string) => void>;
}

const writesByKey = new Map<string, ProfileWrites<unknown>>();

export function profileWritesFor<T>(userId: string, field: string): ProfileWrites<T> {
  const key = `${userId}:${field}`;
  let state = writesByKey.get(key) as ProfileWrites<T> | undefined;
  if (!state) {
    state = { chain: Promise.resolve(), newest: 0, settled: 0, saved: null, choice: undefined, outstanding: [], listeners: new Set(), errorHandlers: new Set() };
    writesByKey.set(key, state as ProfileWrites<unknown>);
  }
  return state;
}

export const profileWritePending = (state: Pick<ProfileWrites<unknown>, "newest" | "settled">) => state.newest > state.settled;

/** The value a field shows when it mounts: a choice still on its way, else what `me` holds. */
export function initialProfileValue<T>(state: ProfileWrites<T>, persisted: T): T {
  return profileWritePending(state) && state.choice !== undefined ? state.choice : persisted;
}

/**
 * Queues the write of `next` behind any earlier one. `persisted` is what `me` holds now, the baseline if nothing
 * is on its way. `apply` puts what the server holds into the app's `me` once the newest write settles; it must
 * check the signed-in person itself, since another may have signed in meanwhile.
 */
export function queueProfileWrite<T>(state: ProfileWrites<T>, next: T, persisted: T, send: (value: T) => Promise<unknown>, apply: (value: T) => void): Promise<void> {
  if (!profileWritePending(state)) state.saved = { value: persisted };
  state.choice = next;
  const ticket = ++state.newest;
  const write = state.chain.then(async () => {
    // A newer value is already queued behind this one: only the newest needs sending.
    if (ticket !== state.newest) return;
    await send(next);
    state.saved = { value: next };
  });
  state.chain = write.catch(() => undefined);
  state.outstanding.push(write);
  write
    .catch((e: unknown) => {
      const message = errorMessage(e);
      state.errorHandlers.forEach((report) => report(message));
    })
    .finally(() => {
      state.settled = Math.max(state.settled, ticket);
      if (ticket === state.newest && state.saved) {
        // The newest write settled: everyone, and `me`, take what the server now holds.
        const held = state.saved.value;
        apply(held);
        state.listeners.forEach((listener) => listener(held));
      }
      if (!profileWritePending(state)) {
        state.saved = null;
        state.choice = undefined;
        state.outstanding = [];
      }
    });
  return write;
}

/**
 * A mounted field's part: it hears what the server holds once the newest write settles (`onSettled`), hears a
 * failure while mounted (`onError`), and, when mounted while writes are still on its way (Profile reopened), puts
 * them in this page's save status as one group, so a save made here meanwhile can't show Saved while one of them
 * may still fail. Settings starts a new save group on navigation, so the group they were first tracked in is gone.
 */
export function useProfileWrites<T>(
  state: ProfileWrites<T>,
  onSettled: (value: T) => void,
  onError: (message: string) => void,
  track: <R>(work: Promise<R>) => Promise<R>,
) {
  useEffect(() => {
    state.listeners.add(onSettled);
    return () => void state.listeners.delete(onSettled);
  }, [state, onSettled]);
  useEffect(() => {
    state.errorHandlers.add(onError);
    return () => void state.errorHandlers.delete(onError);
  }, [state, onError]);
  useEffect(() => {
    // Its failure is reported through errorHandlers above; the tracked copy's rejection is only the indicator's.
    // The whole outstanding group, so an earlier write that fails is not hidden by a later one that lands.
    if (profileWritePending(state) && state.outstanding.length > 0) {
      const group = Promise.allSettled([...state.outstanding]).then((results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      });
      void track(group).catch(() => undefined);
    }
  }, [state, track]);
}
