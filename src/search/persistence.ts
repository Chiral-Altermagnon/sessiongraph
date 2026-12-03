import type { Session } from '@sessiongraph/core/types';

// Bump when the content a preview shows for a session changes shape.
const CACHE_VERSION = 3;
/** Identifies a session's saved content for client-side preview caches. */
export const contentVersion = (session: Session) => JSON.stringify([CACHE_VERSION, session.importVersion, session.historyRevision ?? session.revision, session.updated, session.created, session.projectID, session.directory]);
