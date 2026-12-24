/**
 * Self-contained Node.js child-process bootstrap for BotArk mini apps (#298).
 *
 * Spawned via:
 *   spawn(process.execPath, ['--max-old-space-size=32', '--max-semi-space-size=8', '--stack-size=2048', '-e', MINI_APP_SANDBOX_BOOTSTRAP], { env: { ELECTRON_RUN_AS_NODE: '1', ... }, stdio: ['pipe', 'pipe', 'pipe'] })
 *
 * Running in a dedicated child process (instead of `worker_threads`) guarantees
 * that a V8 heap OOM (`FatalProcessOutOfMemory -> SIGABRT`) terminates only the
 * child and never crashes the BotArk main process. Passing the bootstrap via `-e`
 * avoids reading from inside `app.asar` in packaged Electron builds while staying
 * well below the Windows 32 KiB command-line limit.
 *
 * User code and input arrive exclusively as a single JSON payload over stdin
 * (never string-interpolated into bootstrap source).
 *
 * Security properties:
 * - Runs inside `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`.
 * - Deletes/neuters `ArrayBuffer`, `SharedArrayBuffer`, all TypedArrays, `DataView`,
 *   `WebAssembly`, and `Atomics` (plus their prototype constructors) so external
 *   backing-store allocations cannot bypass V8 heap caps.
 * - Exposes no Node/Electron/Web host globals (`require`, `process`, `Buffer`, `fetch`,
 *   `WebSocket`, timers, `queueMicrotask`).
 * - Tags internal serializer errors with a host-realm `WeakMap` so VM-thrown values
 *   cannot spoof internal error codes.
 * - Serializes return values via property-descriptor inspection (never invoking
 *   getters/setters or `toJSON`), rejecting cycles, Promises, sparse arrays,
 *   custom prototypes, and oversized payloads before writing a single JSON line
 *   to stdout and exiting immediately.
 */
export const MINI_APP_SANDBOX_BOOTSTRAP = String.raw`
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');

const MAX_STDIN_BYTES = 256 * 1024;
const internalCodes = new WeakMap();
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function internalError(code, message) {
  const err = new Error(message);
  internalCodes.set(err, code);
  return err;
}

function errorCodeOf(cause, fallback) {
  if (cause && (typeof cause === 'object' || typeof cause === 'function') && internalCodes.has(cause)) {
    return internalCodes.get(cause);
  }
  return fallback;
}

// Flush synchronously to fd 1 so large replies (> 64 KiB OS pipe buffer) are never
// truncated by an immediate process.exit(0), even if user code queued microtasks.
function writeAllSync(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    try {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written > 0) offset += written;
    } catch (err) {
      const code = err && err.code;
      if (code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EINTR') {
        try { Atomics.wait(sleepCell, 0, 0, 1); } catch (e) {}
        continue;
      }
      break;
    }
  }
}

function reply(payload) {
  try {
    writeAllSync(1, JSON.stringify(payload) + '\n');
  } catch {
    /* parent pipe closed */
  }
}

function fail(errorCode, message) {
  reply({ ok: false, errorCode: String(errorCode), message: String(message).slice(0, 400) });
}

function serializeSafeJson(root, limits) {
  const ancestors = new Set();
  let totalBytes = 0;
  let nodes = 0;
  const chunks = [];

  function push(chunk) {
    totalBytes += Buffer.byteLength(chunk, 'utf8');
    if (totalBytes > limits.maxOutputBytes) {
      throw internalError('output_too_large', 'Mini app output exceeds the ' + limits.maxOutputBytes + '-byte limit');
    }
    chunks.push(chunk);
  }

  function walk(value, depth) {
    nodes += 1;
    if (depth > limits.maxDepth) {
      throw internalError('output_too_deep', 'Mini app output exceeds maximum nesting depth (' + limits.maxDepth + ')');
    }
    if (nodes > limits.maxNodes) {
      throw internalError('output_too_complex', 'Mini app output exceeds maximum node count (' + limits.maxNodes + ')');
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
        throw internalError('invalid_output', 'Mini app output contains a non-finite number');
      }
      push(Object.is(value, -0) ? '0' : String(value));
      return;
    }
    if (t === 'string') {
      if (Buffer.byteLength(value, 'utf8') > limits.maxStringBytes) {
        throw internalError('output_too_large', 'Mini app output string exceeds the ' + limits.maxStringBytes + '-byte limit');
      }
      push(JSON.stringify(value));
      return;
    }
    if (t !== 'object') {
      throw internalError('invalid_output', 'Mini app returned a non-JSON value of type "' + t + '"');
    }

    let thenFn;
    try {
      thenFn = value.then;
    } catch (cause) {
      throw internalError(
        'serialization_error',
        'Mini app output threw while checking for thenable: ' + (cause && cause.message ? cause.message : String(cause))
      );
    }
    if (typeof thenFn === 'function') {
      throw internalError('async_not_supported', 'Mini apps must be synchronous; Promises and thenables are not supported');
    }

    if (ancestors.has(value)) {
      throw internalError('cyclic_output', 'Mini app output contains a cyclic reference');
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const proto = Object.getPrototypeOf(value);
        if (proto !== null && proto !== limits.arrayProto) {
          throw internalError('invalid_output', 'Mini app output array has a custom prototype');
        }
        const len = value.length;
        if (!Number.isSafeInteger(len) || len < 0 || len > limits.maxArrayItems) {
          throw internalError('output_too_large', 'Mini app output array exceeds maximum length (' + limits.maxArrayItems + ')');
        }
        const ownKeys = Object.keys(value);
        if (ownKeys.length !== len) {
          throw internalError('invalid_output', 'Mini app output array must be dense without extra properties');
        }
        push('[');
        for (let i = 0; i < len; i++) {
          if (i > 0) push(',');
          let desc;
          try {
            desc = Object.getOwnPropertyDescriptor(value, String(i));
          } catch (cause) {
            throw internalError(
              'serialization_error',
              'Mini app output array trap threw: ' + (cause && cause.message ? cause.message : String(cause))
            );
          }
          if (!desc) {
            throw internalError('invalid_output', 'Mini app output array contains sparse holes');
          }
          if (desc.get || desc.set) {
            throw internalError('serialization_error', 'Mini app output cannot contain getter/setter properties');
          }
          walk(desc.value, depth + 1);
        }
        push(']');
        return;
      }

      const proto = Object.getPrototypeOf(value);
      if (proto !== null && proto !== limits.objectProto) {
        throw internalError('invalid_output', 'Mini app output must contain only plain JSON objects and arrays');
      }

      let descriptors;
      try {
        descriptors = Object.getOwnPropertyDescriptors(value);
      } catch (cause) {
        throw internalError(
          'serialization_error',
          'Mini app output Proxy trap threw: ' + (cause && cause.message ? cause.message : String(cause))
        );
      }
      const keys = Object.keys(descriptors);
      if (keys.length > limits.maxObjectKeys) {
        throw internalError('output_too_large', 'Mini app output object exceeds maximum key count (' + limits.maxObjectKeys + ')');
      }
      push('{');
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const desc = descriptors[key];
        if (!desc || !desc.enumerable) continue;
        if (Buffer.byteLength(key, 'utf8') > 1024) {
          throw internalError('output_too_large', 'Mini app output property key exceeds 1024 bytes');
        }
        if (desc.get || desc.set) {
          throw internalError('serialization_error', 'Mini app output cannot contain getter/setter properties');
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

function runPayload(payload) {
  const { code, inputJson, limits } = payload;
  if (typeof code !== 'string' || typeof inputJson !== 'string' || !limits || typeof limits !== 'object') {
    fail('invalid_input', 'Malformed sandbox request payload');
    return;
  }

  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });

  // Capture realm prototypes and delete/neuter binary-buffer, wasm, and shared-memory intrinsics
  // so external backing-store allocations cannot bypass V8 heap limits.
  const intrinsics = vm.runInContext(
    '(function () {' +
      'var objectProto = Object.prototype;' +
      'var arrayProto = Array.prototype;' +
      'var banned = [' +
        '"ArrayBuffer","SharedArrayBuffer",' +
        '"Uint8Array","Uint8ClampedArray","Int8Array","Uint16Array","Int16Array",' +
        '"Uint32Array","Int32Array","Float16Array","Float32Array","Float64Array",' +
        '"BigInt64Array","BigUint64Array","DataView","WebAssembly","Atomics"' +
      '];' +
      'for (var i = 0; i < banned.length; i++) {' +
        'var k = banned[i];' +
        'var ctor = globalThis[k];' +
        'if (typeof ctor === "function") {' +
          'var sup = Object.getPrototypeOf(ctor);' +
          'if (typeof sup === "function" && sup !== Function.prototype) {' +
            'try { Object.defineProperty(sup, "constructor", { value: undefined, writable: false, configurable: false }); } catch (e) {}' +
            'if (sup.prototype) {' +
              'try { Object.defineProperty(sup.prototype, "constructor", { value: undefined, writable: false, configurable: false }); } catch (e) {}' +
            '}' +
          '}' +
          'if (ctor.prototype) {' +
            'try { Object.defineProperty(ctor.prototype, "constructor", { value: undefined, writable: false, configurable: false }); } catch (e) {}' +
          '}' +
          'try { Object.defineProperty(ctor, "from", { value: undefined, writable: false, configurable: false }); } catch (e) {}' +
          'try { Object.defineProperty(ctor, "of", { value: undefined, writable: false, configurable: false }); } catch (e) {}' +
        '}' +
        'try { delete globalThis[k]; } catch (e) {}' +
        'if (k in globalThis) {' +
          'try { Object.defineProperty(globalThis, k, { value: undefined, writable: false, configurable: false }); } catch (e) {}' +
        '}' +
      '}' +
      'return { objectProto: objectProto, arrayProto: arrayProto };' +
    '})()',
    context
  );

  sandbox.__miniAppInputJson = inputJson;
  const parsedInput = vm.runInContext('JSON.parse(globalThis.__miniAppInputJson)', context);
  delete sandbox.__miniAppInputJson;
  sandbox.__miniAppInput = parsedInput;

  const prefix = '"use strict";\n';
  const suffix =
    '\n;(function () {\n' +
    '  var __fn = typeof run === "function" ? run : (typeof globalThis.run === "function" ? globalThis.run : null);\n' +
    '  var __arg = globalThis.__miniAppInput;\n' +
    '  delete globalThis.__miniAppInput;\n' +
    '  if (typeof __fn !== "function") return [false];\n' +
    '  return [true, __fn(__arg)];\n' +
    '})();';

  let script;
  try {
    script = new vm.Script(prefix + code + suffix, { filename: 'botark-mini-app.js' });
  } catch (cause) {
    fail('compile_error', cause && cause.message ? cause.message : String(cause));
    return;
  }

  let envelope;
  try {
    envelope = script.runInContext(context);
  } catch (cause) {
    fail('runtime_error', cause && cause.message ? cause.message : String(cause));
    return;
  }

  if (!Array.isArray(envelope) || envelope[0] !== true) {
    fail('missing_run_function', 'Mini app must define a synchronous function run(input)');
    return;
  }

  try {
    const json = serializeSafeJson(envelope[1], {
      maxOutputBytes: limits.maxOutputBytes,
      maxStringBytes: limits.maxOutputBytes,
      maxDepth: limits.maxDepth,
      maxNodes: limits.maxNodes,
      maxArrayItems: limits.maxArrayItems,
      maxObjectKeys: limits.maxObjectKeys,
      objectProto: intrinsics.objectProto,
      arrayProto: intrinsics.arrayProto
    });
    reply({ ok: true, json: json });
  } catch (cause) {
    fail(errorCodeOf(cause, 'serialization_error'), cause && cause.message ? cause.message : String(cause));
  }
}

let stdinBytes = 0;
let overflow = false;
const stdinChunks = [];
process.stdin.on('data', function (chunk) {
  if (overflow) return;
  stdinBytes += chunk.length;
  if (stdinBytes > MAX_STDIN_BYTES) {
    overflow = true;
    stdinChunks.length = 0;
    fail('input_too_large', 'Sandbox request payload exceeds limit');
    process.exit(0);
    return;
  }
  stdinChunks.push(chunk);
});
process.stdin.on('end', function () {
  if (overflow) return;
  try {
    const payload = JSON.parse(Buffer.concat(stdinChunks).toString('utf8'));
    runPayload(payload);
  } catch (cause) {
    fail(errorCodeOf(cause, 'worker_error'), cause && cause.message ? cause.message : String(cause));
  }
  process.exit(0);
});
process.stdin.on('error', function () {
  process.exit(1);
});
process.stdin.resume();
`
