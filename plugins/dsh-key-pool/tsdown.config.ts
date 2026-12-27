/**
 * tsdown config for dsh-key-pool: host entry only (lib/index.js). The client
 * half stays handwritten at lib/client.js (read per request by the web shell),
 * so clean is false to keep it.
 */
import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    name: 'dsh-key-pool',
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2022',
    fixedExtension: false,
    dts: true,
    clean: false,
    deps: { neverBundle: [/^@deepseek-ai\//] },
  },
])
