import type { DatabaseSync } from 'node:sqlite';
import type { Project, Session } from '@sessiongraph/core/types';
import { visibleSessions } from '../src/session-links';
import { filterSessions, fingerprint, type SessionFilters } from './library-query';
import { readProjects, readSessions, statement } from './session-rows';

/** One database generation. Raw and folded views share the same read of the saved rows. */
export class LibraryCatalog {
  readonly projects: Project[];
  readonly names: Map<string, string>;
  private readonly raw: Session[];
  private folded?: Session[];
  private last?: { query: string; selection: SessionSelection };

  constructor(private db: DatabaseSync, readonly generation: string, private libraryID: string | undefined) {
    this.raw = readSessions(db);
    this.projects = readProjects(db);
    this.names = new Map(this.projects.map(p => [p.id, p.name]));
  }

  get visible() { return this.folded ??= visibleSessions(this.raw); }

  /** Keep just the latest filter set for paging, stats and successive searches. */
  select(filters: SessionFilters) {
    const query = JSON.stringify(filters);
    if (this.last?.query === query) return this.last.selection;

    let sessions = filterSessions(filters.raw ? this.raw : this.visible, filters);
    if (filters.dateField === 'message' && sessions.length) {
      // One indexed existence probe per candidate, without a JS/SQLite round trip per row.
      const rows = statement(this.db, `SELECT value FROM json_each(?) AS candidate
        WHERE EXISTS (SELECT 1 FROM messages WHERE session_id=candidate.value
          AND is_user IN (0,1) AND time BETWEEN ? AND ?)`)
        .all(JSON.stringify(sessions.map(s => s.id)), filters.since ?? 0, filters.until ?? Number.MAX_SAFE_INTEGER);
      const ids = new Set(rows.map(row => String(row.value)));
      sessions = sessions.filter(s => ids.has(s.id));
    }
    const selection = new SessionSelection(sessions, this.projects, this.names, this.libraryID);
    this.last = { query, selection };
    return selection;
  }
}

export class SessionSelection {
  private index?: Map<string, Session>;
  private lastKey?: { request: string; digest: string };

  constructor(readonly sessions: Session[], readonly projects: Project[], readonly names: Map<string, string>,
    private libraryID: string | undefined) {}

  withSessions(sessions: Session[]) {
    return new SessionSelection(sessions, this.projects, this.names, this.libraryID);
  }

  get byID() { return this.index ??= new Map(this.sessions.map(s => [s.id, s])); }

  /** Keep cursor identity content-based across processes and unrelated database writes. */
  cursor(kind: string, params: unknown) {
    return () => {
      const request = JSON.stringify([kind, params]);
      if (this.lastKey?.request === request) return this.lastKey.digest;
      const digest = fingerprint([this.libraryID, kind, params, this.sessions]);
      this.lastKey = { request, digest };
      return digest;
    };
  }
}
