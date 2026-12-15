import fs from 'node:fs';
import react from '@vitejs/plugin-react';
import esbuild from 'esbuild';
import { build } from 'vite';

fs.rmSync('out', { recursive: true, force: true });
const node = { bundle: true, platform: 'node', target: 'node24', packages: 'external', sourcemap: true, logLevel: 'warning' };
await esbuild.build({ ...node, entryPoints: { index: 'src/main/index.ts', e2e: 'tests/e2e/main.ts' }, outdir: 'out/main', format: 'esm' });
// A sandboxed preload must be CommonJS.
await esbuild.build({ ...node, entryPoints: ['src/main/preload.ts'], outfile: 'out/main/preload.cjs', format: 'cjs' });
fs.copyFileSync('src/main/icon.png', 'out/main/icon.png');
fs.mkdirSync('out/mcp', { recursive: true });
fs.copyFileSync('src/core/mcp/bridge.mjs', 'out/mcp/bridge.mjs');
await build({
  configFile: false, root: 'src/renderer', base: './', plugins: [react()], logLevel: 'warn',
  resolve: { dedupe: ['react', 'react-dom'] }, // one React copy only: two make every hook call fail with a blank window
  build: { outDir: '../../out/renderer', emptyOutDir: true, modulePreload: { polyfill: false } },
});
