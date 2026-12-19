// No Node APIs, host callbacks, network, module loader or filesystem are exposed to plugin code.
import { parentPort, workerData } from 'node:worker_threads'
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import variant from '@jitl/quickjs-wasmfile-release-sync'

const wasm = await newQuickJSWASMModuleFromVariant(Promise.resolve(variant))
const vm = wasm.newContext()
vm.runtime.setMemoryLimit(8 * 1024 * 1024)
vm.runtime.setMaxStackSize(256 * 1024)
const deadline = performance.now() + 500
vm.runtime.setInterruptHandler(() => performance.now() >= deadline)
try {
  const input = JSON.stringify(JSON.stringify(workerData.params))
  const result = vm.evalCode(
    workerData.codex
      ? '"use strict";\nconst __params=JSON.parse(' +
          input +
          ');\n' +
          'globalThis.files=Object.freeze(Object.assign(Object.create(null),JSON.parse(' +
          JSON.stringify(JSON.stringify(workerData.files)) +
          ')));\n' +
          'globalThis.args=__params.args??[];globalThis.stdin=__params.stdin??"";let __out="";\n' +
          'globalThis.console={log(...xs){__out+=xs.map(x=>typeof x==="string"?x:JSON.stringify(x)).join(" ")+"\\n"}};\n' +
          workerData.source.replace(/^#![^\n]*/, '') +
          '\n;const __value=typeof run==="function"?run(__params.input??__params):undefined;\n' +
          'if(__value instanceof Promise)throw Error("Synchronous scripts only");\n' +
          'JSON.stringify(__value===undefined?{stdout:__out}:__value!==null&&typeof __value==="object"&&!Array.isArray(__value)?__value:{value:__value})'
      : '"use strict";\n' + workerData.source + '\n;JSON.stringify(run(JSON.parse(' + input + ')))',
    'plugin.js',
    { type: 'global' },
  )
  if (result.error) {
    result.error.dispose()
    parentPort!.postMessage(null)
  } else {
    const text = vm.typeof(result.value) === 'string' ? vm.getString(result.value) : ''
    result.value.dispose()
    parentPort!.postMessage(Buffer.byteLength(text) <= 65536 ? text : null)
  }
} finally {
  vm.dispose()
}
