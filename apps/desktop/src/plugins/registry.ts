import { workflowProvider } from './workflow.js'
import { owner, type Runtime } from '@aria/assistant-core'
import { packageProvider } from './packages.js'
import { systemPlugins } from '@aria/contracts/system-plugins'
import type { Database } from '@aria/assistant-core/platform/db'
import type { ProjectBridge } from '@aria/assistant-core/platform/project'
import type { Library } from '@aria/assistant-core/distribution/client'
import type { PluginRunner } from '@aria/assistant-core/contracts/tools'
import { shellProvider } from './shell.js'
import type { WorkspaceRequest } from '@aria/contracts'
import type { Usage } from '../usage.js'
import { extensionProvider } from './extensions.js'
import { MemoryPlugin } from './memory/index.js'
import type { LocalShell } from '../local-shell.js'
import { dispatcher, packageRunners } from '../plugin-tools.js'

type Route = (request: WorkspaceRequest) => unknown
export type Provider = {
  kind: Parameters<PluginRunner>[0]['kind']
  run: PluginRunner
  skills: Library['skills']
  routes: Record<string, Route>
}

export function registerProviders(providers: Provider[], library: Pick<Library, 'skills'>) {
  const routes = new Map<string, Route>()
  const runners = new Map(packageRunners)
  for (const provider of providers) {
    if (runners.has(provider.kind)) throw Error('DUPLICATE_PROVIDER')
    runners.set(provider.kind, provider.run)
    for (const [name, handler] of Object.entries(provider.routes)) {
      if (routes.has(name)) throw Error('DUPLICATE_ROUTE')
      routes.set(name, handler)
    }
  }
  const run = dispatcher(runners)
  const skills: Library['skills'] = (assistant, version) => {
    const installed = [...library.skills(assistant, version)]
    const seen = new Set(installed.map((p) => p.id))
    if (version) for (const p of library.skills(assistant)) seen.add(p.id)
    for (const provider of providers)
      for (const plugin of provider.skills(assistant)) {
        if (seen.has(plugin.id)) continue
        installed.push(plugin)
        seen.add(plugin.id)
      }
    return installed
  }
  function settings(assistant: string) {
    const installed = new Set(library.skills(assistant).map((p) => p.id))
    const available: Record<string, 'ready' | 'conflict'> = {}
    for (const p of systemPlugins)
      if (p.settings && routes.has(p.settings.endpoint)) available[p.id] = installed.has(p.id) ? 'conflict' : 'ready'
    return available
  }
  return { routes, run, skills, settings }
}

export async function registerDesktopPlugins({
  runtime,
  db,
  derive,
  usage,
  library,
  shell,
  projectBridge,
  assertWorkspace,
}: {
  runtime: () => Runtime
  db: Database
  derive: (name: string) => Buffer
  usage: Usage
  library: Library
  shell: LocalShell | undefined
  projectBridge: ProjectBridge | undefined
  assertWorkspace: () => void
}) {
  const memory = new MemoryPlugin(db, derive('personal-context'), usage)

  const providers = [await extensionProvider(db, derive('extensions-v1'))]
  if (shell && projectBridge) providers.push(await shellProvider(db, derive('shell-settings'), shell, projectBridge))
  const registry = registerProviders(providers, library)
  const packages = packageProvider(library, registry.settings, assertWorkspace)
  const workflows = await workflowProvider(
    db,
    derive('workflows'),
    assertWorkspace,
    (assistantId, conversationId) => runtime().queries.snapshot({ ...owner, assistantId, conversationId }),
    (assistantId, conversationId) => runtime().log.search({ ...owner, assistantId, conversationId }),
    (assistant) => runtime().workflowSkills(assistant),
  )
  const management = [packages]
  return {
    conversation: memory,
    clearPreviews: () => management.forEach((p) => p.clear()),
    localRoute: (url: string) => management.find((p) => p.matches(url))?.request,
    ...registry,
    route(url: string, tools: import('@aria/assistant-core').Runtime['codexTools']): Route | undefined {
      if (url === 'workflows/skills')
        return ({ assistant, method }) => {
          if (method !== 'GET') throw Error('INVALID_MESSAGE')
          return runtime().workflowSkills(assistant)
        }
      if (workflows.matches(url)) return workflows.request
      if (memory.matches(url)) return (request) => memory.request(request, tools)
      const handler = registry.routes.get(url)
      // Local-only management endpoints stay reserved even without a native bridge.
      if (!handler && url.startsWith('shell/'))
        return () => {
          throw Error('INVALID_MESSAGE')
        }
      return handler
    },
  }
}
