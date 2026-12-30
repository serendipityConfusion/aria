import { test, expect, vi } from 'vitest'
import { systemPlugins } from '@aria/contracts/system-plugins'
import { dispatchWorkspace, workspaceRegistry } from './index.js'
import { git } from './git.js'
import { runProjectCommand } from './toolchain.js'
import type { ProjectLog } from '../project.js'
import { deviceRegistry } from '../../composition/device-plugins.js'

const scope = { userId: 'owner', assistantId: 'main', conversationId: 'chat' }
const directory = { path: 'project', rootId: 'root', identity: 'id' }
function fixture() {
  const changes = [{ name: 'demo.txt', before: null, after: 'hello' }]
  const bridge = vi.fn(async () => JSON.stringify({ head: 'new' }))
  const committed = vi.fn(async () => ({ head: 'new', branch: 'main' }))
  const add = vi.fn()
  const environment = vi.fn(async () => ({
    settings: { path: 'system', timeout: 60, env: {} },
    recipient: 'old',
    instructions: true,
  }))
  const project = { bridge, checkpoint: async () => changes, committed, add, environment } as unknown as ProjectLog
  const request = {
    scope,
    project,
    directory,
    task: 't',
    version: 1,
    recipient: 'current',
    busy: false,
    active: async () => false,
  }
  const call = (action: string, data: Record<string, unknown> = {}) =>
    dispatchWorkspace({ ...request, input: { action, taskId: 't', ...data } })
  return { request, call, bridge, add, project, environment }
}
test('system actions require a unique provider and an explicit registration', async () => {
  expect(() => workspaceRegistry([git, git])).toThrow('DUPLICATE_PLUGIN')
  expect(() => workspaceRegistry([git, { ...git, id: 'other' }])).toThrow('DUPLICATE_ACTION')
  const { request, call, bridge } = fixture()
  await expect(workspaceRegistry([])({ ...request, input: { action: 'git' } })).rejects.toThrow('INVALID_MESSAGE')
  for (const action of ['constructor', '__proto__', 'instructions', 'shell'])
    await expect(call(action)).rejects.toThrow('INVALID_MESSAGE')
  for (const p of systemPlugins) if (p.tab) expect(await call(p.tab)).toBeDefined()
  expect(bridge).not.toHaveBeenCalled()
  expect(() => deviceRegistry([], []).authorize('files.list', '')).toThrow('PERMISSION_DENIED')
  expect(() => deviceRegistry(['files'], []).authorize('files.write', '只读')).toThrow('PERMISSION_DENIED')
  expect(deviceRegistry([], []).schemas).toEqual([])
  expect(deviceRegistry(['calendar'], []).schemas).toEqual([])
  expect(deviceRegistry(['files'], []).schemas.some((t) => t.id === 'files.read')).toBe(true)
})
test('commit and push require the current task, digest, confirmation and matching receipt', async () => {
  const { request, call, bridge, add } = fixture()
  const { digest } = (await call('checkpoint')) as { digest: string }
  const valid = { digest, confirm: true, branch: 'main', head: 'new' }
  for (const action of ['commit', 'push', 'rollback']) {
    await expect(call(action, { ...valid, confirm: false })).rejects.toThrow('STALE_REVISION')
    await expect(call(action, { ...valid, digest: 'old' })).rejects.toThrow('STALE_REVISION')
    await expect(call(action, { ...valid, taskId: 'other' })).rejects.toThrow('TASK_ACTIVE')
  }
  request.busy = true
  await expect(call('commit', valid)).rejects.toThrow('TASK_ACTIVE')
  request.busy = false
  await expect(call('push', { ...valid, branch: 'other' })).rejects.toThrow('STALE_REVISION')
  await expect(call('push', { ...valid, head: 'old' })).rejects.toThrow('STALE_REVISION')
  expect(bridge).not.toHaveBeenCalled()
  await call('commit', valid)
  expect(add).toHaveBeenCalledWith('chat', 1, 't', '', { kind: 'commit', head: 'new', branch: 'main', digest })
  const push = (await call('push', valid)) as () => Promise<unknown>
  expect(bridge).toHaveBeenCalledTimes(1)
  await push()
  expect(bridge).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'push', directory, branch: 'main', head: 'new' }),
  )
})
test('toolchain settings stay scoped to the assistant and directory, instructions also to recipient', async () => {
  const { call, project, request, bridge, environment } = fixture()
  await expect(call('options')).resolves.toMatchObject({ instructions: false })
  await expect(call('save')).rejects.toThrow('TASK_ACTIVE')
  await expect(
    call('save', { confirm: true, settings: { timeout: 90, path: 'brew', env: { PATH: '/tmp' } } }),
  ).rejects.toThrow('INVALID_INPUT')
  await call('save', {
    confirm: true,
    instructions: true,
    settings: { timeout: 90, path: 'brew', env: { CI: 'true' } },
  })
  expect(environment).toHaveBeenCalledWith('main', directory, {
    instructions: true,
    recipient: 'current',
    settings: { timeout: 90, path: 'brew', env: { CI: 'true' } },
  })
  request.active = async () => true
  await expect(call('reset', { confirm: true })).rejects.toThrow('TASK_ACTIVE')
  const signal = AbortSignal.timeout(5000)
  await runProjectCommand(project, 'main', directory, 'make test', signal)
  expect(environment).toHaveBeenCalledWith('main', directory)
  expect(bridge).toHaveBeenCalledWith(
    { kind: 'shell', command: 'make test', directory, settings: { path: 'system', timeout: 60, env: {} } },
    signal,
  )
})
