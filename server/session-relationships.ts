import type { DatabaseSync } from 'node:sqlite';
import type { Session } from '@sessiongraph/core/types';
import { statement } from './session-rows';

interface Relationship {
  id: string;
  kind: 'child' | 'fork' | 'provider-link';
  direction: 'parent' | 'child' | 'outgoing' | 'incoming';
  imported: boolean;
}

/** Read the raw neighborhood, including provider sessions folded out of the graph. */
export function readRelationships(db: DatabaseSync, session: Session) {
  const { id, parentID, forkID, linkedSessionIDs = [] } = session;
  const items: Relationship[] = [];
  const targets = [parentID, forkID, ...linkedSessionIDs].filter(Boolean);
  if (targets.length) {
    const rows = statement(db, 'SELECT id FROM sessions WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(targets));
    const imported = new Set(rows.map(row => String(row.id)));
    if (parentID && parentID !== forkID) items.push({ id: parentID, kind: 'child', direction: 'parent', imported: imported.has(parentID) });
    if (forkID) items.push({ id: forkID, kind: 'fork', direction: 'parent', imported: imported.has(forkID) });
    for (const target of linkedSessionIDs) items.push({ id: target, kind: 'provider-link', direction: 'outgoing', imported: imported.has(target) });
  }

  // Look up only incoming edges. Keep the catalog's latest-activity order, including
  // its locale-aware tie break, and list ancestry before a provider link from the same session.
  const incoming = statement(db, `SELECT s.id, s.parent_id, s.fork_id,
      max(s.created, coalesce(nullif(s.last_message_at, 0), s.created)) AS activity,
      l.session_id IS NOT NULL AS linked
    FROM sessions s LEFT JOIN linked_sessions l ON l.session_id=s.id AND l.linked_session_id=?
    WHERE s.id IN (
      SELECT id FROM sessions WHERE parent_id=?
      UNION SELECT id FROM sessions WHERE fork_id=?
      UNION SELECT session_id FROM linked_sessions WHERE linked_session_id=?
    )`).all(id, id, id, id);
  incoming.sort((a, b) => Number(b.activity) - Number(a.activity) || String(a.id).localeCompare(String(b.id)));
  for (const row of incoming) {
    const target = String(row.id);
    if (row.fork_id === id) items.push({ id: target, kind: 'fork', direction: 'child', imported: true });
    else if (row.parent_id === id) items.push({ id: target, kind: 'child', direction: 'child', imported: true });
    if (row.linked) items.push({ id: target, kind: 'provider-link', direction: 'incoming', imported: true });
  }
  return items;
}
