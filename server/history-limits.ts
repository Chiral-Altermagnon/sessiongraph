// Cursor validation only: retention has no cumulative session or timeline quota.
export const MAX_SESSION_RECORDS = Number.MAX_SAFE_INTEGER;
export const MAX_TIMELINE_EVENTS = Number.MAX_SAFE_INTEGER;

// Resource guards for adapters that parse whole native records/snapshots in memory.
// Exceeding these fails explicitly rather than committing a shortened snapshot.
export const HISTORY_RECORD_BYTES = 64_000_000;
export const HISTORY_SNAPSHOT_BYTES = 512_000_000;
