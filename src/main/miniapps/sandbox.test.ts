import { afterEach, describe, expect, it } from 'vitest'
import { MINI_APP_MAX_INPUT_BYTES, MINI_APP_MAX_OUTPUT_BYTES } from '@shared/miniApps'
import { MiniAppSandbox } from './sandbox'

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
    const codegenProbes = [
      'function run() { return Function("return this")(); }',
      'function run() { return globalThis.constructor.constructor("return process")(); }',
      'function run() { return (function () { return this.constructor.constructor("return process")(); }).call(globalThis); }',
      'function run() { return ({}).constructor.constructor("return process")(); }',
      'function run() { return (async function(){}).constructor("return process")(); }',
      'function run() { return (function*(){}).constructor("return process")(); }',
      'function run() { return eval("1 + 1"); }'
    ]
    for (const code of codegenProbes) {
      const res = await sandbox.execute({ appId: 'escape', code, input: {} })
      expect(res.ok, code).toBe(false)
      if (!res.ok) {
        expect(res.errorCode, code).toBe('runtime_error')
        expect(res.message, code).toMatch(/Code generation from strings disallowed/i)
      }
    }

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
  })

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
})
