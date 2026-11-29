import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rows } from '../server/adapters/sqlite-histories';

test('bounded SQLite reads preserve NUL-containing text, Unicode, blobs and scalar types on Node 22', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE messages(id INTEGER, content TEXT, payload BLOB, amount REAL, optional TEXT)');
    const content = '\0json:🌌\0prompt\0', payload = Buffer.from([0, 255, 1, 0]);
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(1, content, payload, 1.5, null);
    const [row] = rows(db, 'messages', ['id', 'content', 'payload', 'amount', 'optional', 'missing'], ['id', 1]);
    assert.equal(row.content, content);
    assert.ok(row.payload instanceof Uint8Array);
    assert.deepEqual(Buffer.from(row.payload), payload);
    assert.equal(row.id, 1); assert.equal(row.amount, 1.5);
    assert.equal(row.optional, null); assert.equal(row.missing, null);
    assert.deepEqual(Object.keys(row), ['id', 'content', 'payload', 'amount', 'optional', 'missing']);
  } finally { db.close(); }
});

test('SQLite iteration retains its prepared statement across garbage collection', async () => {
  const module = new URL('../server/sqlite.ts', import.meta.url).href;
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import { iterate } from ${JSON.stringify(module)};
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE messages(id INTEGER); INSERT INTO messages VALUES (1), (2), (3)');
      const ids = [];
      for (const row of iterate(db, 'SELECT id FROM messages WHERE id >= ? ORDER BY id', 1)) {
        global.gc();
        ids.push(row.id);
      }
      console.log(JSON.stringify(ids));
    } finally { db.close(); }
  `;
  const result = await promisify(execFile)(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script]);
  assert.deepEqual(JSON.parse(result.stdout), [1, 2, 3]);
});
