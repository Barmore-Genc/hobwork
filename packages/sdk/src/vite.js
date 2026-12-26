// Plain JavaScript with a .d.ts next to it, because Vite loads vite.config.ts
// dependencies with Node, which does not strip types under node_modules.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { parseHobworkJson } from './hobwork-json.js'

function readHobworkConfig(dir) {
  return parseHobworkJson(readFileSync(join(dir, 'hobwork.json'), 'utf8'))
}

function handlerPaths(config) {
  return [config.routes, config.crons, config.webhooks, config.triggers]
    .flatMap((entries) => Object.values(entries ?? {}))
    .map((entry) => entry.handler)
}

// Hobwork loads each handler in hobwork.json from dist/handlers/<path without
// extension>.js, with its dependencies bundled in.
export function handlerEntries(dir) {
  const handlers = handlerPaths(readHobworkConfig(dir))
  return Object.fromEntries(handlers.map((path) => [path.replace(/^\.\//, '').replace(/\.[cm]?[jt]sx?$/, ''), path]))
}

const WASM_ENTRY = fileURLToPath(new URL('./runner/wasm-entry.ts', import.meta.url))
const WASM_WIT = fileURLToPath(new URL('../wit', import.meta.url))
const WASM_EXTERNALS = ['wasi:http/types@0.2.12']

function wasmHandlersPlugin(dir, handlers) {
  const id = 'virtual:hobwork-handlers'
  const resolved = '\0' + id
  return {
    name: 'hobwork-wasm-handlers',
    resolveId(source) {
      if (source === id) return resolved
      return null
    },
    load(source) {
      if (source !== resolved) return null
      const imports = handlers.map((path, index) => `import h${index} from ${JSON.stringify(resolve(dir, path))}`)
      const entries = handlers.map((path, index) => `${JSON.stringify(path)}: h${index}`)
      return `${imports.join('\n')}\nexport const handlers = { ${entries.join(', ')} }\n`
    },
  }
}

function componentizeEnv() {
  // ComponentizeJS gives Wizer only the variables it sets itself, so an image
  // build as root in a read-only container otherwise looks for its cache in
  // /root/.cache/wasmtime.
  return Object.fromEntries(
    ['HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TMPDIR']
      .filter((name) => process.env[name])
      .map((name) => [name, process.env[name]]),
  )
}

async function componentizeWasm(entryPath, outputPath) {
  let componentize
  try {
    ;({ componentize } = await import('@bytecodealliance/componentize-js'))
  } catch (err) {
    throw new Error(`Building a Wasm hob needs @bytecodealliance/componentize-js in the build environment: ${err instanceof Error ? err.message : String(err)}`)
  }
  let result
  try {
    result = await componentize({
      sourcePath: entryPath,
      witPath: WASM_WIT,
      worldName: 'wasi:http/proxy@0.2.12',
      env: componentizeEnv(),
      // No filesystem/terminal imports and no engine fetch-event router; the
      // bundled entry installs wasi:http/incoming-handler itself.
      disableFeatures: ['fetch-event', 'stdio'],
    })
  } catch (err) {
    throw new Error(
      `Componentizing the handlers failed: ${err instanceof Error ? err.message : String(err)}. ComponentizeJS evaluates module top level at build time (Wizer), so keep handler modules side-effect-free at top level`,
    )
  }
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, result.component)
}

export function hobworkViteConfig(dir = process.cwd()) {
  const config = readHobworkConfig(dir)
  const isWasm = config.runtime === 'wasm'
  const wasmHandlers = isWasm ? handlerPaths(config) : []
  // Vite loads the config once per environment build, so the handlers output dir and
  // buildApp must agree on one path rather than each creating its own temp dir.
  const wasmWork = isWasm ? join(tmpdir(), `hobwork-wasm-${process.pid}-${createHash('sha1').update(dir).digest('hex').slice(0, 12)}`) : undefined
  return {
    base: '/',
    plugins: [react(), tailwindcss(), ...(isWasm ? [wasmHandlersPlugin(dir, wasmHandlers)] : [])],
    // `vite build` builds the dashboard (client) and the handlers. The dashboard
    // is optional: a hob without index.html has no UI.
    builder: {
      async buildApp(builder) {
        const hasUi = existsSync(join(dir, 'index.html'))
        // The client build empties dist/. Without it, an index.html left from an
        // earlier build would still be served as the hob's UI.
        if (!hasUi) rmSync(join(dir, 'dist'), { recursive: true, force: true })
        if (isWasm) {
          if (hasUi) await builder.build(builder.environments.client)
          await builder.build(builder.environments.handlers)
          try {
            await componentizeWasm(join(wasmWork, 'entry.js'), join(dir, 'dist', 'handler.wasm'))
          } finally {
            rmSync(wasmWork, { recursive: true, force: true })
          }
          return
        }
        for (const environment of Object.values(builder.environments)) {
          if (environment.name === 'client' && !hasUi) continue
          await builder.build(environment)
        }
      },
    },
    environments: {
      client: { build: { rollupOptions: { input: 'index.html' } } },
      handlers: isWasm
        ? {
            consumer: 'server',
            resolve: { noExternal: true },
            build: {
              outDir: wasmWork,
              emptyOutDir: true,
              rollupOptions: {
                input: WASM_ENTRY,
                external: WASM_EXTERNALS,
                preserveEntrySignatures: 'strict',
                output: { format: 'es', entryFileNames: 'entry.js', codeSplitting: false },
              },
            },
          }
        : {
            consumer: 'server',
            resolve: { noExternal: true },
            build: {
              outDir: 'dist/handlers',
              rollupOptions: { input: handlerEntries(dir), output: { format: 'es', entryFileNames: '[name].js' } },
            },
          },
    },
    test: {
      include: ['tests/**/*.test.ts'],
      // Isolating each test file re-imports every dependency per file, which makes
      // the suite about 4x slower in the VM. Test files share modules instead, and
      // mocks, stubbed globals and env vars are reset after every test.
      isolate: false,
      restoreMocks: true,
      unstubGlobals: true,
      unstubEnvs: true,
    },
  }
}
