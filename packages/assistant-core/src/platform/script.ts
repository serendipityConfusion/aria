import { Worker } from 'node:worker_threads'

// One disposable VM per call. A wall-clock deadline also covers compilation and VM startup.
export async function runScript(
  source: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  codex = false,
  files: Readonly<Record<string, string>> = {},
) {
  signal.throwIfAborted()
  const worker = new Worker(
    new URL(import.meta.url.endsWith('.ts') ? './script-worker.ts' : './script-worker.js', import.meta.url),
    {
      workerData: { source, params, codex, files },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 48, stackSizeMb: 4 },
    },
  )
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)])
  try {
    const text = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(Error('PLUGIN_SCRIPT_FAILED'))
      worker.once('error', fail)
      worker.once('exit', fail)
      worker.once('message', (msg) =>
        typeof msg === 'string' && msg && Buffer.byteLength(msg) <= 65536 ? resolve(msg) : fail(),
      )
      deadline.addEventListener('abort', fail, { once: true })
    })
    return JSON.parse(text) as Record<string, unknown>
  } finally {
    await worker.terminate()
  }
}

export async function runCodexJS(
  impl: import('../modules/plugins/contract/index.js').LocalImplementation,
  params: Record<string, unknown>,
  signal: AbortSignal,
  files?: Readonly<Record<string, string>>,
) {
  if (impl.kind !== 'codex' || !/\.[cm]?js$/i.test(impl.path)) throw Error('PLUGIN_SCRIPT_FAILED')
  return runScript(impl.source, params, signal, true, files)
}
