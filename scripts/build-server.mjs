import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
await build({ entryPoints: { server: 'server/standalone.ts', cli: 'server/cli.ts', 'install-cli': 'server/cli-install-main.ts', 'semantic-worker': 'server/semantic/worker.ts' }, bundle: true, platform: 'node', target: 'node22.15', format: 'esm', outdir: 'dist-server', outExtension: { '.js': '.mjs' },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
// onnxruntime-web loads its WASM runtime beside the bundle. Model weights are never bundled.
for (const file of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) await copyFile(`node_modules/onnxruntime-web/dist/${file}`, `dist-server/${file}`);
