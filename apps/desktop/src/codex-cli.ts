import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const framework = '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework'
// No fallback to an unsandboxed interpreter. Only the selected snapshot and runtime are readable.
const profile = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "Program")))
(allow file-read* file-map-executable (literal (param "Program")) (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (subpath (param "Inputs")) (literal (param "Script")) (literal "/dev/null") (literal "/dev/urandom"))
(allow file-read-metadata (path-ancestors (param "Program")) (path-ancestors (param "Script")))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease") (sysctl-name "kern.osversion") (sysctl-name "kern.ostype"))`

export async function runCodexCli(
  path: string,
  source: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  files: Readonly<Record<string, string>> = {},
) {
  signal.throwIfAborted()
  const py = /\.py$/i.test(path)
  const { args = [], stdin = '' } = params
  if (
    process.platform !== 'darwin' ||
    (!py && !/\.(sh|bash)$/i.test(path)) ||
    !Array.isArray(args) ||
    args.some((a) => typeof a !== 'string') ||
    typeof stdin !== 'string'
  )
    throw Error('PLUGIN_SCRIPT_FAILED')
  const program = py ? await realpath('/Library/Developer/CommandLineTools/usr/bin/python3') : '/bin/bash'
  if (
    py &&
    (!program.startsWith(framework + '/') ||
      !/^\/Versions\/[0-9.]+\/bin\/python3[.0-9]*$/.test(program.slice(framework.length)))
  )
    throw Error('PLUGIN_SCRIPT_FAILED')
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'aria-skill-'))
  try {
    // Only materialize checked, per-turn snapshots, never mount the original directory.
    const inputs = join(dir, 'inputs')
    await mkdir(inputs, { mode: 0o700 })
    for (const [name, text] of Object.entries(files)) {
      if (
        !name.isWellFormed() ||
        /[\\:\p{Cc}\p{Cf}]/u.test(name) ||
        name.split('/').some((part) => !part || part.startsWith('.'))
      )
        throw Error('INVALID_INPUT')
      const target = join(inputs, name)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, text, { flag: 'wx', mode: 0o400 })
    }
    const file = join(dir, py ? 'main.py' : 'main.sh')
    await writeFile(file, source, { flag: 'wx', mode: 0o600 })
    const rules = py
      ? profile +
        '\n(allow file-read* file-map-executable (subpath "' +
        framework +
        '"))\n(allow process-exec (literal "' +
        program.replace(/\/bin\/python3[.0-9]*$/, '/Resources/Python.app/Contents/MacOS/Python') +
        '"))'
      : profile
    const options = py ? ['-I', '-S', '-B'] : ['--noprofile', '--norc']
    return await new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(
        '/usr/bin/sandbox-exec',
        [
          '-D',
          'Program=' + program,
          '-D',
          'Script=' + file,
          '-D',
          'Inputs=' + inputs,
          '-p',
          rules,
          program,
          ...options,
          file,
          ...args,
        ],
        {
          signal,
          timeout: 3000,
          killSignal: 'SIGKILL',
          maxBuffer: 65536,
          cwd: inputs,
          env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
          encoding: 'utf8',
        },
        (err, stdout) => (err ? reject(Error('PLUGIN_SCRIPT_FAILED')) : resolve({ stdout })),
      )
      child.stdin?.on('error', () => {}).end(stdin)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
