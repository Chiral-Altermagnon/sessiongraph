import type { Session } from '@sessiongraph/core/types';

/** One map entry per unambiguous app/provider binding; saved histories stay separate. */
export function visibleSessions(sessions: Session[]): Session[] {
  const owners = new Map<string, Session | null>();
  for (const session of sessions) {
    if (session.source !== 't3-code') continue;
    // Count every claimant, including empty/pending ones, before deciding ownership.
    for (const id of session.linkedSessionIDs || []) {
      if (!owners.has(id)) owners.set(id, session);
      else if (owners.get(id) !== session) owners.set(id, null);
    }
  }
  const unique = new Map<string, string>();
  for (const [id, owner] of owners) {
    const history = owner?.coverage?.history;
    if (owner?.activity?.userMessages && (history === 'complete' || history === 'partial')) unique.set(id, owner.id);
  }
  const visible: Session[] = [];
  for (const session of sessions) {
    if (unique.has(session.id)) continue;
    const parentID = session.parentID ? unique.get(session.parentID) || session.parentID : undefined;
    const forkID = session.forkID ? unique.get(session.forkID) || session.forkID : undefined;
    visible.push(parentID === session.parentID && forkID === session.forkID ? session : { ...session, parentID, forkID });
  }
  return visible;
}

export function sessionMatchesSource(session: Session, source: string): boolean {
  return !source || session.source === source || Boolean(session.source === 't3-code' && session.linkedSessionIDs?.some((id) => id.startsWith(`${source}:`)));
}
