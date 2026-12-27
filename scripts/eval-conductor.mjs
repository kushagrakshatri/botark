import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))

const server = await createServer({
  root,
  configFile: false,
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true },
  appType: 'custom',
  resolve: {
    alias: {
      '@shared': resolve(root, 'src/shared')
    }
  }
})

try {
  const mod = await server.ssrLoadModule('/tests/conductor-eval/run.ts')
  const code = await mod.runConductorEval(process.argv.slice(2))
  process.exitCode = code
} finally {
  await server.close()
}
