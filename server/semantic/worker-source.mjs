// Source-mode entry for the semantic worker (tests and `pnpm dev`). Worker threads can
// ignore `--import tsx` in execArgv, so register tsx from inside the thread.
// Builds use the bundled semantic-worker.mjs instead.
import { register } from 'tsx/esm/api';
register();
await import('./worker.ts');
