import { execFile } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Only the host supplies executable paths, arguments and sandbox rules.
const profile = `(version 1)
(deny default)
(allow file-write-data (literal "/dev/null"))
(import "dyld-support.sb")
(allow process-exec (literal (param "Program")))
(allow file-read* file-map-executable (literal (param "Program")) (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-read* (subpath (param "Inputs")) (literal "/dev/null") (literal "/dev/urandom"))
(allow file-read-metadata (path-ancestors (param "Inputs")) (path-ancestors (param "Program")))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease") (sysctl-name "kern.osversion") (sysctl-name "kern.ostype"))`
async function jqPath() {
  for (const prefix of ['/opt/homebrew', '/usr/local']) {
    const path = await realpath(prefix + '/bin/jq').catch(() => null)
    if (
      path &&
      path.startsWith(prefix + '/Cellar/jq/') &&
      /^[0-9._-]+\/bin\/jq$/.test(path.slice((prefix + '/Cellar/jq/').length))
    )
      return path
  }
  throw Error('PLUGIN_CLI_FAILED')
}
export async function runLocalCli(program: 'git' | 'jq', params: Record<string, unknown>, signal: AbortSignal) {
  signal.throwIfAborted()
  const git = program === 'git'
  const fields = git ? ['before', 'after'] : ['json']
  if (
    process.platform !== 'darwin' ||
    (!git && program !== 'jq') ||
    Object.keys(params).length !== fields.length ||
    fields.some(
      (k) =>
        !Object.hasOwn(params, k) ||
        typeof params[k] !== 'string' ||
        !params[k].isWellFormed() ||
        params[k].includes('\0'),
    ) ||
    Buffer.byteLength(JSON.stringify(params)) > 16384
  )
    throw Error('INVALID_INPUT')
  if (!git) JSON.parse(String(params.json))
  const bin = git ? '/Library/Developer/CommandLineTools/usr/bin/git' : await jqPath()
  const args = git
    ? ['--no-pager', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', 'before', 'after']
    : ['-S', '.']
  const rules = git
    ? profile
    : profile +
      `
 (allow file-read-metadata (literal "/opt/homebrew/opt/oniguruma") (literal "/usr/local/opt/oniguruma"))
 (allow file-read* file-map-executable (regex #"^/(opt/homebrew|usr/local)/Cellar/(jq|oniguruma)/[0-9._-]+/lib/lib(jq|onig)[0-9.]*[.]dylib$"))`
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'aria-cli-'))
  try {
    if (git)
      for (const name of fields) await writeFile(join(dir, name), String(params[name]), { flag: 'wx', mode: 0o400 })
    signal.throwIfAborted()
    return await new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(
        '/usr/bin/sandbox-exec',
        ['-D', 'Program=' + bin, '-D', 'Inputs=' + dir, '-p', rules, bin, ...args],
        {
          cwd: dir,
          env: {
            LANG: 'C',
            HOME: dir,
            GIT_ATTR_NOSYSTEM: '1',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CEILING_DIRECTORIES: dir,
          },
          signal,
          timeout: 3000,
          killSignal: 'SIGKILL',
          maxBuffer: 65536,
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          // git diff returns 1 for different inputs.
          if (signal.aborted || stderr || (err && !(git && err.code === 1 && stdout.startsWith('diff --git '))))
            reject(Error('PLUGIN_CLI_FAILED'))
          else resolve({ stdout })
        },
      )
      child.stdin?.on('error', () => {}).end(git ? '' : String(params.json))
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
