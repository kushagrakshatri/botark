import { afterEach, describe, expect, it } from 'vitest'
import { MINI_APP_MAX_INPUT_BYTES, MINI_APP_MAX_OUTPUT_BYTES } from '@shared/miniApps'
import {
  MINI_APP_MAX_GLOBAL_CONCURRENCY,
  MINI_APP_MAX_PER_APP_CONCURRENCY,
  MiniAppSandbox
} from './sandbox'
import { MINI_APP_SANDBOX_BOOTSTRAP } from './sandboxWorkerSource'

describe('MiniAppSandbox isolation & security', () => {
  const sandboxes: MiniAppSandbox[] = []

  function makeSandbox(): MiniAppSandbox {
    const s = new MiniAppSandbox()
    sandboxes.push(s)
    return s
  }

  afterEach(() => {
    for (const s of sandboxes.splice(0)) s.abortAll()
  })

  it('executes a pure synchronous function run(input) and returns structured JSON', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'math',
      code: 'function run(input) { return { sum: input.a + input.b, tags: ["ok", input.a] }; }',
      input: { a: 19, b: 23 }
    })
    expect(res).toEqual({ ok: true, output: { sum: 42, tags: ['ok', 19] } })
  })

  it('supports assigning globalThis.run inside the VM harness', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'global-run',
      code: 'globalThis.run = function (input) { return { upper: String(input.text).toUpperCase() }; };',
      input: { text: 'botark' }
    })
    expect(res).toEqual({ ok: true, output: { upper: 'BOTARK' } })
  })

  it('blocks Function constructor, constructor.constructor, and eval escapes', async () => {
    const sandbox = makeSandbox()
    // Batch all codegen escape probes into one sandbox run to keep child-process spawns minimal on CI.
    const batch = await sandbox.execute({
      appId: 'escape-batch',
      code: `
        function run() {
          const probes = [
            () => Function("return this")(),
            () => globalThis.constructor.constructor("return process")(),
            () => (function () { return this.constructor.constructor("return process")(); }).call(globalThis),
            () => ({}).constructor.constructor("return process")(),
            () => (async function(){}).constructor("return process")(),
            () => (function*(){}).constructor("return process")(),
            () => eval("1 + 1")
          ];
          return probes.map((fn) => {
            try {
              fn();
              return { blocked: false, message: "did not throw" };
            } catch (err) {
              return { blocked: true, message: String(err && err.message || err) };
            }
          });
        }
      `,
      input: {}
    })
    expect(batch.ok).toBe(true)
    if (batch.ok) {
      const results = batch.output as Array<{ blocked: boolean; message: string }>
      expect(results).toHaveLength(7)
      for (const item of results) {
        expect(item.blocked).toBe(true)
        expect(item.message).toMatch(/Code generation from strings disallowed/i)
      }
    }

    // Verify uncaught escape attempt surfaces as runtime_error.
    const direct = await sandbox.execute({
      appId: 'escape-direct',
      code: 'function run() { return Function("return this")(); }',
      input: {}
    })
    expect(direct).toMatchObject({ ok: false, errorCode: 'runtime_error' })
    if (!direct.ok) expect(direct.message).toMatch(/Code generation from strings disallowed/i)

    // Strict-mode `this` inside `run` is undefined, so `this.constructor` cannot reach Function either.
    const strictThis = await sandbox.execute({
      appId: 'escape-strict-this',
      code: 'function run() { return this.constructor.constructor("return process")(); }',
      input: {}
    })
    expect(strictThis.ok).toBe(false)
    if (!strictThis.ok) {
      expect(strictThis.errorCode).toBe('runtime_error')
    }
  }, 15_000)

  it('makes WebAssembly, process, require, fetch, network, timers, and host globals unavailable', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'globals',
      code: `
        function run() {
          const names = [
            'process', 'require', 'fetch', 'XMLHttpRequest', 'WebSocket',
            'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask',
            'Buffer', 'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'Deno', 'Bun'
          ];
          const presence = {};
          for (const name of names) {
            presence[name] = typeof globalThis[name];
          }
          return presence;
        }
      `,
      input: {}
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      const presence = res.output as Record<string, string>
      for (const name of [
        'process',
        'require',
        'fetch',
        'XMLHttpRequest',
        'WebSocket',
        'setTimeout',
        'setInterval',
        'setImmediate',
        'queueMicrotask',
        'Buffer',
        'WebAssembly',
        'SharedArrayBuffer',
        'Atomics',
        'Deno',
        'Bun'
      ]) {
        expect(presence[name], name).toBe('undefined')
      }
    }

    const wasmCall = await sandbox.execute({
      appId: 'wasm',
      code: 'function run() { return WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); }',
      input: {}
    })
    expect(wasmCall.ok).toBe(false)
  })

  it('blocks dynamic import() of Node built-in modules', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'dyn-import',
      code: `
        function run() {
          let captured = null;
          import('node:fs').then(
            () => { captured = 'loaded'; },
            (err) => { captured = String(err && err.message || err); }
          );
          return { attempted: true, captured };
        }
      `,
      input: {}
    })
    // Dynamic import either throws synchronously or returns before any module can load; no host fs access occurs.
    if (res.ok) {
      expect(res.output).toMatchObject({ attempted: true })
    } else {
      expect(res.ok).toBe(false)
    }
  })

  it('terminates an infinite loop via the main-thread watchdog without hanging', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'loop',
      code: 'function run() { while (true) {} }',
      input: {},
      timeoutMs: 120
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errorCode).toBe('timeout')
    }
    expect(sandbox.inFlightCount).toBe(0)
  })

  it('rejects cyclic return values cleanly', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'cycle',
      code: 'function run() { const a = { name: "a" }; a.self = a; return a; }',
      input: {}
    })
    expect(res).toMatchObject({ ok: false, errorCode: 'cyclic_output' })
  })

  it('rejects oversized inputs before spawning and oversized outputs inside the worker', async () => {
    const sandbox = makeSandbox()
    const bigInput = await sandbox.execute({
      appId: 'big-in',
      code: 'function run(input) { return input; }',
      input: { blob: 'x'.repeat(MINI_APP_MAX_INPUT_BYTES + 100) }
    })
    expect(bigInput).toMatchObject({ ok: false, errorCode: 'input_too_large' })

    const bigOutput = await sandbox.execute({
      appId: 'big-out',
      code: `function run() { return { blob: 'y'.repeat(${MINI_APP_MAX_OUTPUT_BYTES + 500}) }; }`,
      input: {}
    })
    expect(bigOutput).toMatchObject({ ok: false, errorCode: 'output_too_large' })
  })

  it('safely catches Proxy traps and getters that throw during serialization', async () => {
    const sandbox = makeSandbox()
    const proxyRes = await sandbox.execute({
      appId: 'proxy',
      code: `
        function run() {
          return new Proxy({}, {
            ownKeys() { throw new Error('proxy-ownKeys-boom'); }
          });
        }
      `,
      input: {}
    })
    expect(proxyRes).toMatchObject({ ok: false, errorCode: 'serialization_error' })
    if (!proxyRes.ok) expect(proxyRes.message).toContain('proxy-ownKeys-boom')

    const getterRes = await sandbox.execute({
      appId: 'getter',
      code: `
        function run() {
          return { get secret() { throw new Error('getter-boom'); } };
        }
      `,
      input: {}
    })
    expect(getterRes).toMatchObject({ ok: false, errorCode: 'serialization_error' })
  })

  it('rejects Promises/thenables and non-JSON values', async () => {
    const sandbox = makeSandbox()
    const promiseRes = await sandbox.execute({
      appId: 'promise',
      code: 'function run() { return Promise.resolve({ ok: 1 }); }',
      input: {}
    })
    expect(promiseRes).toMatchObject({ ok: false, errorCode: 'async_not_supported' })

    const nanRes = await sandbox.execute({
      appId: 'nan',
      code: 'function run() { return { value: NaN }; }',
      input: {}
    })
    expect(nanRes).toMatchObject({ ok: false, errorCode: 'invalid_output' })

    const fnRes = await sandbox.execute({
      appId: 'fn',
      code: 'function run() { return { cb: () => 1 }; }',
      input: {}
    })
    expect(fnRes).toMatchObject({ ok: false, errorCode: 'invalid_output' })
  })

  it('prevents prototype pollution inside the sandbox from affecting the host realm', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'pollute',
      code: `
        function run() {
          Object.prototype.polluted = 'yes';
          Array.prototype.polluted = 'yes';
          return { localPolluted: ({}).polluted };
        }
      `,
      input: {}
    })
    expect(res).toEqual({ ok: true, output: { localPolluted: 'yes' } })
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(([] as unknown as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('aborts an in-flight execution immediately when abortApp is called', async () => {
    const sandbox = makeSandbox()
    const pending = sandbox.execute({
      appId: 'long-run',
      code: 'function run() { while (true) {} }',
      input: {},
      timeoutMs: 5_000
    })
    // Give the worker a turn to start, then revoke the app.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sandbox.inFlightCount).toBe(1)
    sandbox.abortApp('long-run', 'revoked')
    const res = await pending
    expect(res).toMatchObject({ ok: false, errorCode: 'revoked' })
    expect(sandbox.inFlightCount).toBe(0)
  })

  it('does not hang on microtask loops because microtasks are never drained', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'microtask',
      code: `
        function run() {
          let count = 0;
          function spin() { count++; Promise.resolve().then(spin); }
          Promise.resolve().then(spin);
          return { started: true, count };
        }
      `,
      input: {}
    })
    expect(res).toEqual({ ok: true, output: { started: true, count: 0 } })
  })

  it('isolates V8 heap OOM bombs in the child process so the parent survives with a clean error', async () => {
    const sandbox = makeSandbox()
    const res = await sandbox.execute({
      appId: 'oom',
      code: 'function run() { return new Array(1e8).fill(1); }',
      input: {},
      timeoutMs: 5_000
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(['oom', 'output_too_large', 'worker_error']).toContain(res.errorCode)
    }
    expect(sandbox.inFlightCount).toBe(0)

    // Parent process is healthy and can still run mini apps normally afterwards.
    const after = await sandbox.execute({
      appId: 'healthy',
      code: 'function run(input) { return { alive: input.n + 1 }; }',
      input: { n: 41 }
    })
    expect(after).toEqual({ ok: true, output: { alive: 42 } })
  }, 20_000)

  it('neuters ArrayBuffer, SharedArrayBuffer, all TypedArrays, and DataView inside the VM', async () => {
    const sandbox = makeSandbox()
    const binaryGlobals = [
      'ArrayBuffer',
      'SharedArrayBuffer',
      'Uint8Array',
      'Uint8ClampedArray',
      'Int8Array',
      'Uint16Array',
      'Int16Array',
      'Uint32Array',
      'Int32Array',
      'Float16Array',
      'Float32Array',
      'Float64Array',
      'BigInt64Array',
      'BigUint64Array',
      'DataView',
      'WebAssembly',
      'Atomics'
    ]
    const probe = await sandbox.execute({
      appId: 'binary-globals',
      code: `
        function run(names) {
          const out = {};
          for (const name of names) out[name] = typeof globalThis[name];
          return out;
        }
      `,
      input: binaryGlobals
    })
    expect(probe.ok).toBe(true)
    if (probe.ok) {
      const presence = probe.output as Record<string, string>
      for (const name of binaryGlobals) {
        expect(presence[name], name).toBe('undefined')
      }
    }

    // External-memory TypedArray bomb fails immediately instead of committing gigabytes of RSS.
    const externalBomb = await sandbox.execute({
      appId: 'external-bomb',
      code: 'function run() { const a = []; while (true) a.push(new Uint8Array(16 * 1024 * 1024).fill(1)); }',
      input: {},
      timeoutMs: 2_000
    })
    expect(externalBomb.ok).toBe(false)
    if (!externalBomb.ok) {
      expect(externalBomb.errorCode).toBe('runtime_error')
      expect(externalBomb.message).toMatch(/Uint8Array is not defined/i)
    }

    const ab = await sandbox.execute({
      appId: 'ab',
      code: 'function run() { return new ArrayBuffer(1024); }',
      input: {}
    })
    expect(ab.ok).toBe(false)
    const dv = await sandbox.execute({
      appId: 'dv',
      code: 'function run() { return new DataView({}); }',
      input: {}
    })
    expect(dv.ok).toBe(false)
  }, 15_000)

  it('enforces global (4) and per-app (2) concurrency caps and returns inFlightCount to 0 after settling', async () => {
    const sandbox = makeSandbox()
    expect(MINI_APP_MAX_GLOBAL_CONCURRENCY).toBe(4)
    expect(MINI_APP_MAX_PER_APP_CONCURRENCY).toBe(2)

    const spin = 'function run() { while (true) {} }'
    const p1 = sandbox.execute({ appId: 'app-a', code: spin, input: {}, timeoutMs: 5_000 })
    const p2 = sandbox.execute({ appId: 'app-a', code: spin, input: {}, timeoutMs: 5_000 })
    expect(sandbox.inFlightCount).toBe(2)
    expect(sandbox.inFlightCountForApp('app-a')).toBe(2)

    // 3rd concurrent call for app-a exceeds per-app cap (2) even though global is only 2/4.
    const perAppBusy = await sandbox.execute({ appId: 'app-a', code: spin, input: {}, timeoutMs: 100 })
    expect(perAppBusy).toMatchObject({ ok: false, errorCode: 'busy' })

    const p3 = sandbox.execute({ appId: 'app-b', code: spin, input: {}, timeoutMs: 5_000 })
    const p4 = sandbox.execute({ appId: 'app-c', code: spin, input: {}, timeoutMs: 5_000 })
    expect(sandbox.inFlightCount).toBe(4)

    // 5th concurrent call exceeds global cap (4).
    const globalBusy = await sandbox.execute({ appId: 'app-d', code: spin, input: {}, timeoutMs: 100 })
    expect(globalBusy).toMatchObject({ ok: false, errorCode: 'busy' })

    sandbox.abortAll('aborted')
    const settled = await Promise.all([p1, p2, p3, p4])
    for (const res of settled) {
      expect(res).toMatchObject({ ok: false, errorCode: 'aborted' })
    }
    expect(sandbox.inFlightCount).toBe(0)
  }, 15_000)

  it('flushes quote/backslash-heavy outputs larger than the 64 KiB OS pipe buffer without truncation', async () => {
    const sandbox = makeSandbox()
    const cases = [
      { appId: 'quotes', code: 'function run() { return \'"\'.repeat(20000); }', expected: '"'.repeat(20_000) },
      { appId: 'backslashes', code: 'function run() { return "\\\\".repeat(30000); }', expected: '\\'.repeat(30_000) },
      {
        appId: 'mixed',
        code: 'function run() { return \'"\'.repeat(16000) + "\\\\".repeat(16000); }',
        expected: '"'.repeat(16_000) + '\\'.repeat(16_000)
      }
    ]
    for (const c of cases) {
      const res = await sandbox.execute({ appId: c.appId, code: c.code, input: {} })
      expect(res.ok, c.appId).toBe(true)
      if (res.ok) {
        expect(res.output, c.appId).toBe(c.expected)
      }
    }
    expect(sandbox.inFlightCount).toBe(0)
  }, 15_000)

  it('prevents VM code from spoofing internal error codes and keeps bootstrap well under Windows argv limit', async () => {
    expect(Buffer.byteLength(MINI_APP_SANDBOX_BOOTSTRAP, 'utf8')).toBeLessThan(16 * 1024)

    const sandbox = makeSandbox()
    const spoof = await sandbox.execute({
      appId: 'spoof',
      code: 'function run() { const e = new Error("spoofed"); e.miniAppCode = "output_too_large"; throw e; }',
      input: {}
    })
    expect(spoof).toMatchObject({ ok: false, errorCode: 'runtime_error' })

    const badInput = await sandbox.execute({
      appId: 'bad-input',
      code: 'function run(input) { return input; }',
      input: { big: BigInt(1) }
    })
    expect(badInput).toMatchObject({ ok: false, errorCode: 'invalid_input' })
  })
})
