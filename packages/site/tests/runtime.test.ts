import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the deployed API imports in plain Node without a TypeScript loader', () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('../../../scripts/build-site-api.mjs', import.meta.url))]);
  const entry = new URL('../api/index.mjs', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { default: api } = await import(${JSON.stringify(entry)});
    const response = await api.fetch(new Request('https://sessiongraph.ai/api/health'));
    console.log(JSON.stringify({ status: response.status, body: await response.json() }));
  `], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  const result = JSON.parse(output);
  assert.equal(result.status, 200);
  assert.equal(typeof result.body.ready, 'boolean');
});
