import type { CliReport } from '@aria/contracts'
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, basename, isAbsolute } from 'node:path'
import type { ProjectBridge, TrustedCommand } from '@aria/assistant-core/platform/project'
import type { InstalledPlugin } from '@aria/assistant-core/manifest'
import type { PluginRunner } from '@aria/assistant-core/contracts/tools'
import { runPluginTool } from './plugin-tools.js'

const paths = ['/opt/homebrew/bin', '/usr/local/bin', '/Library/Developer/CommandLineTools/usr/bin', '/usr/bin', '/bin']
const pluginId = 'trustedcli'
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const inputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['argv', 'stdin'],
  properties: {
    argv: {
      type: 'array',
      items: { type: 'string', maxLength: 4096 },
      maxItems: 64,
      description: '独立参数，不包含程序名，不进行 shell 展开',
    },
    stdin: { type: 'string', description: '标准输入，不需要时填空字符串' },
  },
}
const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['stdout', 'stderr', 'exitCode', 'truncated'],
  properties: {
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    exitCode: { type: 'integer' },
    truncated: { type: 'boolean' },
  },
}
function find(program: string) {
  if (!/^[a-zA-Z0-9_+.-]+$/.test(basename(program)) || (!isAbsolute(program) && basename(program) !== program)) return
  for (const dir of paths) {
    if (isAbsolute(program) && dirname(program) !== dir) continue
    try {
      const executable = realpathSync(join(dir, basename(program)))
      if (
        !paths.includes(dirname(executable)) &&
        !/^\/(opt\/homebrew|usr\/local)\/Cellar\/[a-zA-Z0-9_+@.-]+\/[a-zA-Z0-9_+.-]+\/bin\/[a-zA-Z0-9_+.-]+$/.test(
          executable,
        )
      )
        continue
      const st = statSync(executable, { bigint: true })
      if (!st.isFile() || st.size > 128n * 1024n * 1024n || (st.mode & 0o6002n) !== 0n) continue
      accessSync(executable, constants.X_OK)
      return { executable, key: [executable, st.dev, st.ino, st.size, st.ctimeNs].join(':') }
    } catch {
      continue
    }
  }
}

// Only the user's private config can register programs. No discovery from cwd, PATH or plugin manifests.
export class TrustedCli {
  private verified = new Map<string, string>()
  private cache = new Map<string, { key: string; plugin: InstalledPlugin }>()
  constructor(
    private bridge: ProjectBridge,
    private config = join(homedir(), '.config', 'aria', 'cli.json'),
  ) {}
  report(assistant: string): CliReport {
    const report: CliReport = { status: 'ready', entries: [] }
    this.plugins(assistant, report)
    return report
  }
  plugins(assistant: string, report?: CliReport): InstalledPlugin[] {
    try {
      const st = lstatSync(this.config, { bigint: true })
      if (!st.isFile() || st.size > 32768n || Number(st.uid) !== process.getuid?.() || (st.mode & 0o077n) !== 0n)
        throw Error()
      const raw = readFileSync(this.config, 'utf8')
      const entries = JSON.parse(raw)
      if (!Array.isArray(entries) || entries.length > 32) throw Error()
      const seen = new Set<string>()
      const versions: Record<string, string> = {}
      const shared: string[] = []
      const commands = new Map<string, { description: string; command: TrustedCommand }>()
      const keys = [assistant, raw, String(st.ino), String(st.ctimeNs)]
      for (const entry of entries) {
        const { id, program, description, mode, timeoutMs = 10000 } = entry
        if (
          !['main', 'life'].includes(entry.assistant) ||
          Object.keys(entry).some(
            (k) => !['assistant', 'id', 'program', 'description', 'mode', 'timeoutMs', 'share'].includes(k),
          )
        )
          throw Error()
        if (entry.assistant !== assistant) continue
        if (
          typeof id !== 'string' ||
          !/^[a-z][a-z0-9_]{0,23}$/.test(id) ||
          id === 'choose' ||
          (entry.share !== undefined && typeof entry.share !== 'boolean') ||
          seen.has(id) ||
          typeof description !== 'string' ||
          !description.trim() ||
          description.length > 240 ||
          typeof program !== 'string' ||
          !['isolated', 'read', 'scratch', 'network'].includes(mode) ||
          !Number.isSafeInteger(timeoutMs) ||
          timeoutMs < 100 ||
          timeoutMs > 20000
        )
          throw Error()
        seen.add(id)
        const found = find(program)
        const version =
          found &&
          (this.verified.get(found.key) ??
            found.executable.match(/\/Cellar\/[^/]+\/(\d+\.\d+\.\d+)(?:_\d+)?\/bin\//)?.[1])
        if (version) versions[pluginId + '.' + id] = version
        if (entry.share) shared.push(pluginId + '.' + id)
        if (report)
          report.entries.push({
            id,
            program: found?.executable ?? program,
            mode,
            timeoutMs,
            available: !!found,
            shared: entry.share === true,
            ...(version ? { cliVersion: version } : {}),
          })
        if (!found) continue
        keys.push(found.key)
        commands.set(id, { description, command: { executable: found.executable, digest: '', mode, timeoutMs } })
      }
      const key = hash(JSON.stringify(keys))
      const prior = this.cache.get(assistant)
      if (prior?.key === key) return [prior.plugin]
      if (!commands.size) return []
      const tools: InstalledPlugin['tools'][number][] = []
      const skills: InstalledPlugin['skills'][number][] = []
      for (const [name, { description, command }] of commands) {
        command.digest = hash(readFileSync(command.executable))
        const id = pluginId + '.' + name
        tools.push({
          id,
          permission: id,
          description: basename(command.executable) + ' · ' + command.mode + ' · ' + description,
          permissionReason: '运行用户配置的本机程序，核对参数和权限后仅执行一次。',
          target: 'server',
          effect: 'read',
          egress: command.mode === 'network' ? { kind: 'third_party', hosts: [] } : { kind: 'none' },
          longRunning: false,
          inputSchema,
          outputSchema,
          implementation: { kind: 'cli', program: 'trusted', command },
        })
        skills.push({
          id,
          name: 'CLI ' + name,
          description,
          instructions:
            '按用户要求调用 ' +
            id +
            '。参数逐项传递，不使用 shell 语法。检查 exitCode、stderr 和 truncated，不把临时副本修改说成已保存。',
          examples: [],
          keywords: [description],
          toolIds: [id],
        })
      }
      const picker = pluginId + '.choose'
      skills.push({
        id: picker,
        name: '本机命令行',
        description: '选择获准的本机命令',
        instructions: '只使用本轮提供的工具。独立传递 argv 和 stdin。每次先核对回执后再决定下一步，临时副本不会保留。',
        examples: [],
        keywords: [],
        toolIds: tools.map((t) => t.id),
      })
      const plugin = {
        cliPicker: picker,
        cliVersions: versions,
        id: pluginId,
        version: '1.0.0',
        digest: hash(JSON.stringify([key, tools])),
        skills,
        tools,
        exports: shared.filter((id) => tools.some((t) => t.id === id)),
      }
      this.cache.set(assistant, { key, plugin })
      return [plugin]
    } catch (error) {
      if (report) {
        report.status = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'empty' : 'invalid'
        report.entries = []
      }
      this.cache.delete(assistant)
      return []
    }
  }
  run: PluginRunner = async (impl, params, signal, files) => {
    if (impl.kind !== 'cli' || impl.program !== 'trusted') return runPluginTool(impl, params, signal, files)
    const { command, directory } = impl
    const { argv, stdin } = params
    if (
      !Array.isArray(argv) ||
      argv.some((v) => typeof v !== 'string' || v.includes('\0')) ||
      typeof stdin !== 'string' ||
      !!directory !== (command.mode === 'read' || command.mode === 'scratch')
    )
      throw Error('INVALID_INPUT')
    const receipt = JSON.parse(
      await this.bridge({ kind: 'cli', ...command, argv, stdin, ...(directory ? { directory } : {}) }, signal),
    )
    // Never launch probes during discovery. Only learn from a separately approved version call.
    if (argv.length === 1 && argv[0] === '--version' && !stdin && receipt.exitCode === 0 && !receipt.truncated) {
      const version = /^(?:[a-zA-Z0-9_. +()-]{0,80}?[ -])?v?(\d{1,9}\.\d{1,9}\.\d{1,9})(?:[ \r\n]|$)/.exec(
        String(receipt.stdout),
      )?.[1]
      const found = find(command.executable) ?? find(basename(command.executable))
      if (
        version &&
        found?.executable === command.executable &&
        hash(readFileSync(found.executable)) === command.digest
      ) {
        this.verified.set(found.key, version)
        this.cache.clear()
      }
    }
    return receipt
  }
}
