/**
 * tsdown config for dsh-skill-search: one host entry. @deepseek-ai/* stays
 * external and resolves from this package's linked node_modules at runtime.
 */
import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    name: 'dsh-skill-search',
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
