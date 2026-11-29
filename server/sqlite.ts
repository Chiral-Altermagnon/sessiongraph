import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/** Early Node 22 iterators do not keep their prepared statement alive across GC. */
export function iterate(db: DatabaseSync, sql: string, ...values: SQLInputValue[]) {
  const statement = db.prepare(sql);
  return Object.assign(statement.iterate(...values), { retainedStatement: statement });
}
