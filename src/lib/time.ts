export const iso = (d: Date): string => d.toISOString();
export const nowIso = (): string => new Date().toISOString();
export const addMs = (d: Date, ms: number): Date => new Date(d.getTime() + ms);

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
