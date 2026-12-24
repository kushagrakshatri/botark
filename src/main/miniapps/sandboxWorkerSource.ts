/**
 * Self-contained Node.js worker bootstrap for BotArk mini apps (#298).
 *
 * Executed via `new Worker(MINI_APP_WORKER_SOURCE, { eval: true, resourceLimits })`
 * so it runs identically in Vitest, dev, and packaged asar builds without
 * needing a separate unpacked worker file.
 *
 * Security properties:
 * - Runs inside a fresh worker thread with strict V8 heap/stack resourceLimits.
 * - Compiles user code inside `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`.
 * - Exposes no Node/Electron/Web host globals (`require`, `process`, `Buffer`, `fetch`,
 *   `WebSocket`, timers, `queueMicrotask`, `WebAssembly`, `SharedArrayBuffer`, `Atomics`).
 * - Serializes the return value inside the worker using descriptor inspection
 *   (never invoking getters/setters or `toJSON`), rejecting cycles, Promises,
 *   non-plain objects, sparse arrays, and oversized payloads before posting a
 *   plain JSON string back to the main thread.
 */
export const MINI_APP_WORKER_SOURCE = String.raw`
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

function fail(errorCode, message) {
  try {
    parentPort.postMessage({ ok: false, errorCode: String(errorCode), message: String(message).slice(0, 400) });
  } catch {
    /* parent already gone */
  }
}

function serializeSafeJson(root, limits) {
  const ancestors = new Set();
  let totalBytes = 0;
  let nodes = 0;
  const chunks = [];

  function push(chunk) {
    totalBytes += Buffer.byteLength(chunk, 'utf8');
    if (totalBytes > limits.maxOutputBytes) {
      const err = new Error('Mini app output exceeds the ' + limits.maxOutputBytes + '-byte limit');
      err.miniAppCode = 'output_too_large';
      throw err;
    }
    chunks.push(chunk);
  }

  function walk(value, depth) {
    nodes += 1;
    if (depth > limits.maxDepth) {
      const err = new Error('Mini app output exceeds maximum nesting depth (' + limits.maxDepth + ')');
      err.miniAppCode = 'output_too_deep';
      throw err;
    }
    if (nodes > limits.maxNodes) {
      const err = new Error('Mini app output exceeds maximum node count (' + limits.maxNodes + ')');
      err.miniAppCode = 'output_too_complex';
      throw err;
    }

    if (value === null) {
      push('null');
      return;
    }
    const t = typeof value;
    if (t === 'boolean') {
      push(value ? 'true' : 'false');
      return;
    }
    if (t === 'number') {
      if (!Number.isFinite(value)) {
        const err = new Error('Mini app output contains a non-finite number');
        err.miniAppCode = 'invalid_output';
        throw err;
      }
      push(Object.is(value, -0) ? '0' : String(value));
      return;
    }
    if (t === 'string') {
      if (Buffer.byteLength(value, 'utf8') > limits.maxStringBytes) {
        const err = new Error('Mini app output string exceeds the ' + limits.maxStringBytes + '-byte limit');
        err.miniAppCode = 'output_too_large';
        throw err;
      }
      push(JSON.stringify(value));
      return;
    }
    if (t !== 'object') {
      const err = new Error('Mini app returned a non-JSON value of type "' + t + '"');
      err.miniAppCode = 'invalid_output';
      throw err;
    }

    // Reject Promises and thenables: mini apps are pure synchronous functions.
    let thenFn;
    try {
      thenFn = value.then;
    } catch (cause) {
      const err = new Error('Mini app output threw while checking for thenable: ' + (cause && cause.message ? cause.message : String(cause)));
      err.miniAppCode = 'serialization_error';
      throw err;
    }
    if (typeof thenFn === 'function') {
      const err = new Error('Mini apps must be synchronous; Promises and thenables are not supported');
      err.miniAppCode = 'async_not_supported';
      throw err;
    }

    if (ancestors.has(value)) {
      const err = new Error('Mini app output contains a cyclic reference');
      err.miniAppCode = 'cyclic_output';
      throw err;
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== null && proto !== limits.arrayProto) {
          const err = new Error('Mini app output array has a custom prototype');
          err.miniAppCode = 'invalid_output';
          throw err;
        }
        const len = value.length;
        if (!Number.isSafeInteger(len) || len < 0 || len > limits.maxArrayItems) {
          const err = new Error('Mini app output array exceeds maximum length (' + limits.maxArrayItems + ')');
          err.miniAppCode = 'output_too_large';
          throw err;
        }
        const ownKeys = Object.keys(value);
        if (ownKeys.length !== len) {
          const err = new Error('Mini app output array must be dense without extra properties');
          err.miniAppCode = 'invalid_output';
          throw err;
        }
        push('[');
        for (let i = 0; i < len; i++) {
          if (i > 0) push(',');
          let desc;
          try {
            desc = Object.getOwnPropertyDescriptor(value, String(i));
          } catch (cause) {
            const err = new Error('Mini app output array trap threw: ' + (cause && cause.message ? cause.message : String(cause)));
            err.miniAppCode = 'serialization_error';
            throw err;
          }
          if (!desc) {
            const err = new Error('Mini app output array contains sparse holes');
            err.miniAppCode = 'invalid_output';
            throw err;
          }
          if (desc.get || desc.set) {
            const err = new Error('Mini app output cannot contain getter/setter properties');
            err.miniAppCode = 'serialization_error';
            throw err;
          }
          walk(desc.value, depth + 1);
        }
        push(']');
        return;
      }

      const proto = Object.getPrototypeOf(value);
      if (proto !== null && proto !== limits.objectProto) {
        const err = new Error('Mini app output must contain only plain JSON objects and arrays');
        err.miniAppCode = 'invalid_output';
        throw err;
      }

      let descriptors;
      try {
        descriptors = Object.getOwnPropertyDescriptors(value);
      } catch (cause) {
        const err = new Error('Mini app output Proxy trap threw: ' + (cause && cause.message ? cause.message : String(cause)));
        err.miniAppCode = 'serialization_error';
        throw err;
      }
      const keys = Object.keys(descriptors);
      if (keys.length > limits.maxObjectKeys) {
        const err = new Error('Mini app output object exceeds maximum key count (' + limits.maxObjectKeys + ')');
        err.miniAppCode = 'output_too_large';
        throw err;
      }
      push('{');
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const desc = descriptors[key];
        if (!desc || !desc.enumerable) continue;
        if (Buffer.byteLength(key, 'utf8') > 1024) {
          const err = new Error('Mini app output property key exceeds 1024 bytes');
          err.miniAppCode = 'output_too_large';
          throw err;
        }
        if (desc.get || desc.set) {
          const err = new Error('Mini app output cannot contain getter/setter properties');
          err.miniAppCode = 'serialization_error';
          throw err;
        }
        if (!first) push(',');
        first = false;
        push(JSON.stringify(key));
        push(':');
        walk(desc.value, depth + 1);
      }
      push('}');
    } finally {
      ancestors.delete(value);
    }
  }

  walk(root, 0);
  return chunks.join('');
}

try {
  const { code, inputJson, limits } = workerData;
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });

  // Capture realm prototypes and strip non-compute intrinsics before running user code.
  const intrinsics = vm.runInContext(
    '(() => {' +
      'const objectProto = Object.prototype;' +
      'const arrayProto = Array.prototype;' +
      'delete globalThis.WebAssembly;' +
      'delete globalThis.SharedArrayBuffer;' +
      'delete globalThis.Atomics;' +
      'return { objectProto, arrayProto };' +
    '})()',
    context
  );

  // Parse input inside the VM realm so user code never touches host-realm objects.
  sandbox.__miniAppInputJson = inputJson;
  const parsedInput = vm.runInContext('JSON.parse(globalThis.__miniAppInputJson)', context);
  delete sandbox.__miniAppInputJson;
  sandbox.__miniAppInput = parsedInput;

  const prefix =
    '"use strict";\n' +
    'delete globalThis.WebAssembly;\n' +
    'delete globalThis.SharedArrayBuffer;\n' +
    'delete globalThis.Atomics;\n';
  const suffix =
    '\n;(function () {\n' +
    '  const __fn = typeof run === "function" ? run : (typeof globalThis.run === "function" ? globalThis.run : null);\n' +
    '  const __arg = globalThis.__miniAppInput;\n' +
    '  delete globalThis.__miniAppInput;\n' +
    '  if (typeof __fn !== "function") {\n' +
    '    const __err = new Error("Mini app must define a synchronous function run(input)");\n' +
    '    __err.miniAppCode = "missing_run_function";\n' +
    '    throw __err;\n' +
    '  }\n' +
    '  return __fn(__arg);\n' +
    '})();';

  let script;
  try {
    script = new vm.Script(prefix + code + suffix, { filename: 'botark-mini-app.js' });
  } catch (cause) {
    fail('compile_error', cause && cause.message ? cause.message : String(cause));
    process.exit(0);
  }

  let rawResult;
  try {
    rawResult = script.runInContext(context);
  } catch (cause) {
    const codeName = cause && cause.miniAppCode ? cause.miniAppCode : 'runtime_error';
    fail(codeName, cause && cause.message ? cause.message : String(cause));
    process.exit(0);
  }

  let json;
  try {
    json = serializeSafeJson(rawResult, {
      maxOutputBytes: limits.maxOutputBytes,
      maxStringBytes: limits.maxOutputBytes,
      maxDepth: limits.maxDepth,
      maxNodes: limits.maxNodes,
      maxArrayItems: limits.maxArrayItems,
      maxObjectKeys: limits.maxObjectKeys,
      objectProto: intrinsics.objectProto,
      arrayProto: intrinsics.arrayProto
    });
  } catch (cause) {
    const codeName = cause && cause.miniAppCode ? cause.miniAppCode : 'serialization_error';
    fail(codeName, cause && cause.message ? cause.message : String(cause));
    process.exit(0);
  }

  parentPort.postMessage({ ok: true, json });
  process.exit(0);
} catch (cause) {
  fail('worker_error', cause && cause.message ? cause.message : String(cause));
  process.exit(1);
}
`
