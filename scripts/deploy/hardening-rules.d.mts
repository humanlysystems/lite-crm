export declare const MINIMUM_TLS_VERSION: "1.2";
export declare function tlsNeedsRaise(currentVersion: unknown): boolean;
export declare function isDmarcRecord(txtContent: unknown): boolean;
export declare const DMARC_POLICIES: readonly ["quarantine", "none"];
export declare function dmarcRecordFor(policy: string): string;
export declare function zoneForHostname(hostname: string, zones: string[]): string | null;
export declare function r2DevUrlIsEnabled(wranglerOutput: string): boolean;
