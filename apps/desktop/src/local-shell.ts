import { settings } from '@aria/assistant-core/platform/workspace/environment'
export { settings }
import type { ShellSettings } from '@aria/contracts'
import { scratchPreview } from '@aria/assistant-core/platform/project'
import { shellDefaults as defaults, shellPlugin } from '@aria/assistant-core/distribution/shell'
import type { ProjectBridge, ShellPolicy, ShellOutput } from '@aria/assistant-core/platform/project'
import type { PluginRunner } from '@aria/assistant-core/contracts/tools'
import { runPluginTool } from './plugin-tools.js'

export class LocalShell {
  private readonly builtins = new Map(['main', 'life'].map((id) => [id, shellPlugin(id)]))
  private configs = new Map<string, ShellSettings>()
  configure(id: string, value: unknown) {
    const config = settings(value)
    this.configs.set(id, config)
    this.builtins.set(id, shellPlugin(id, config))
    return config
  }
  config(id: string) {
    return this.configs.get(id) ?? defaults
  }
  private active = new Map<
    string,
    ShellOutput & { taskId: string; callId: string; timeoutMs: number; mode: ShellPolicy['mode'] }
  >()
  jobs(assistant: string) {
    return [...this.active].flatMap(([key, { stdout: _, stderr: __, ...job }]) =>
      key.startsWith(assistant + '/') ? [{ conversationId: key.slice(assistant.length + 1), ...job }] : [],
    )
  }
  progress(assistant: string, id: string) {
    return this.active.get(assistant + '/' + id) ?? null
  }
  constructor(private bridge: ProjectBridge) {}
  plugins(assistant: string) {
    const plugin = this.builtins.get(assistant)
    return plugin ? [plugin] : []
  }
  run: PluginRunner = async (impl, params, signal, files) => {
    if (impl.kind !== 'shell') return runPluginTool(impl, params, signal, files)
    const { command, stdin } = params
    const { directory, command: policy } = impl
    if (
      typeof command !== 'string' ||
      !command.trim() ||
      command.includes('\0') ||
      typeof stdin !== 'string' ||
      !!directory !== ['read', 'scratch'].includes(policy.mode)
    )
      throw Error('INVALID_INPUT')
    const run = impl.execution
    const key = run && run.assistantId + '/' + run.conversationId
    const state = {
      taskId: run?.taskId ?? '',
      callId: run?.callId ?? '',
      mode: policy.mode,
      timeoutMs: policy.timeoutMs,
      stdout: '',
      stderr: '',
      elapsedMs: 0,
    }
    if (key) this.active.set(key, state)
    try {
      const result = JSON.parse(
        await this.bridge(
          {
            kind: 'localShell',
            ...policy,
            command,
            stdin,
            ...(run && policy.mode === 'scratch' ? { session: run.session } : {}),
            ...(directory ? { directory } : {}),
          },
          signal,
          (output) => Object.assign(state, output),
        ),
      )
      if (result.preview) {
        if (policy.mode === 'scratch' && result.exitCode === 0)
          Object.defineProperty(result, scratchPreview, { value: result.preview })
        delete result.preview
      }
      return result
    } finally {
      if (key && this.active.get(key) === state) this.active.delete(key)
    }
  }
}
