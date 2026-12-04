/**
 * tsdown config for dsh-auto-continue: one host entry, no client half.
 * The built `lib/index.js` is what the profile loader imports.
 */
import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    name: 'dsh-auto-continue',
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    fixedExtension: false,
    dts: true,
    clean: true,
    deps: { neverBundle: [/^@deepseek-ai\//] },
  },
])
