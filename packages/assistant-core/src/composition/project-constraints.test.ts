import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { Gateway } from '../modules/devices/internal/gateway.js'
import { demoProvider, type Provider } from '../modules/models/internal/provider.js'
import { ProjectLog } from '../platform/project.js'
import { testDatabase } from '../platform/testing.js'
import { createRuntime, owner } from './runtime.js'

test('authorized projects enforce the current user boundary through restart, retry and stop', async () => {
  const db = await testDatabase()
  const receiptKey = randomBytes(32)
  const bridge = vi.fn(async () => '退出码 1\nFAIL')
  const writable = vi.spyOn(Gateway.prototype, 'supportsFileWrite').mockReturnValue(true)
  const offers: string[][] = []
  let prompt = ''
  let interrupt: (() => Promise<void>) | undefined
  let propose = ''
  let command = 'make test'
  let newTask = false
  const provider: Provider = {
    ...demoProvider,
    async request(purpose, ...rest) {
      if (purpose === 'intent') return { kind: 'intent', keywords: [], relation: newTask ? 'new' : 'continue' }
      if (rest[6]) return { kind: 'finish', text: '验证退出码 1' }
      prompt = rest[0].map((m) => m.content).join('\n')
      offers.push((rest[3] ?? []).map((t) => t.id))
      if (!propose) return { kind: 'ask', text: '下一步？' }
      const toolId = propose
      propose = ''
      if (interrupt) {
        const during = interrupt
        interrupt = undefined
        await during()
      }
      if (toolId === 'project.plan')
        return { kind: 'call', toolId, providerCallId: randomUUID(), params: { steps: ['检查'], completed: 0 } }
      return {
        kind: 'call',
        toolId,
        providerCallId: randomUUID(),
        params:
          toolId === 'project.shell' ? { command } : { relativePath: 'example.ts', mode: 'create', content: 'test' },
      }
    },
  }
  let summary: string | undefined
  const boot = async () => {
    const runtime = await createRuntime(db, provider, '../../plugins', ['files'], {
      receiptKey,
      handoff: {
        async bind() {},
        async context() {
          return summary
        },
        async clear() {
          summary = undefined
        },
      },
      localDeviceKey: 'a'.repeat(64),
      projectBridge: bridge,
      bindings: ['files.search', 'files.read'],
    })
    await runtime.start()
    return runtime
  }
  let runtime = await boot()
  try {
    const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
    await db
      .sql()
      .query("UPDATE access_policies SET device_id='mac',name='Mac',root=$1,bound=true", [
        JSON.stringify({ id: 'root', alias: '项目' }),
      ])
    await db.sql().query(
      `INSERT INTO access_directories(conversation_id,user_id,assistant_id,version,device_id,root_id,directory)
      VALUES($1,$2,$3,1,'mac','root',$4)`,
      [scope.conversationId, scope.userId, scope.assistantId, JSON.stringify({ identity: 'id', path: '' })],
    )
    const send = async (text: string, tool = '', projectMode?: 'verify' | 'modify') => {
      propose = tool
      await runtime.commands.submit(
        scope,
        randomUUID(),
        text,
        undefined,
        1,
        undefined,
        undefined,
        projectMode ? { projectMode } : {},
      )
      await runtime.idle()
      return runtime.queries.snapshot(scope)
    }
    const mutations = () =>
      offers
        .at(-1)
        ?.filter((id) => ['files.write', 'files.patch', 'project.shell'].includes(id))
        .sort()
    const submitMode = (
      projectMode: import('@aria/contracts').ProjectMode,
      text = '修复项目代码并运行 make test',
      id = randomUUID(),
    ) => runtime.commands.submit(scope, id, text, undefined, 1, undefined, undefined, { projectMode })
    await expect(submitMode('modify', '/retry')).rejects.toThrow('INVALID_MESSAGE')
    await expect(submitMode('invalid' as never)).rejects.toThrow('INVALID_MESSAGE')
    const key = randomUUID()
    await submitMode('plan', undefined, key)
    await runtime.idle()
    expect(mutations()).toEqual([])
    await expect(submitMode('modify', undefined, key)).rejects.toThrow('ID_REUSED')
    await runtime.stop()
    runtime = await boot()
    expect((await runtime.queries.snapshot(scope)).task?.projectMode).toBe('plan')
    expect((await send('继续', 'project.shell')).task?.retryAvailable).toBe(true)
    expect((await send('/retry', 'files.write')).task?.projectMode).toBe('plan')
    expect(mutations()).toEqual([])
    expect(bridge).not.toHaveBeenCalled()
    await submitMode('verify')
    await runtime.idle()
    expect(mutations()).toEqual(['project.shell'])
    await submitMode('modify')
    await runtime.idle()
    expect(mutations()).toEqual(['files.patch', 'files.write', 'project.shell'])
    await submitMode('explain')
    await runtime.idle()
    expect(mutations()).toEqual([])
    expect((await send('/stop')).task?.projectMode).toBeUndefined()
    await send('修改文件 notes.md：写入前先确认，内容改为 Beta', '', 'modify')
    expect(prompt).toContain('由宿主展示差异')
    expect(mutations()).toEqual(['files.write'])
    await send('/stop')
    const planned = await send('运行 make test', 'project.plan', 'verify')
    const planEvent = planned.events.findLast((e) => e.type === 'step.completed' && e.data.toolId === 'project.plan')
    expect(planEvent?.data).toMatchObject({ count: 1, completed: 0, requestId: expect.any(String) })
    expect(JSON.stringify(planEvent?.data)).not.toContain('检查')
    expect(offers.at(-2)).toContain('project.plan')
    expect(offers.at(-1)).not.toContain('project.plan')
    expect(mutations()).toEqual(['project.shell'])
    await send('/stop')
    await submitMode('explain')
    await runtime.idle()
    await send('/stop')
    const auto = await send('帮我修复项目测试失败')
    expect(auto.events.findLast((e) => e.type === 'task.waiting_input')?.data).toMatchObject({
      reason: 'PROJECT_MODE',
      upgrade: 'modify',
    })
    expect(mutations()).toEqual([])
    await runtime.stop()
    runtime = await boot()
    const resume = (modePromptSeq: number) =>
      runtime.commands.submit(scope, randomUUID(), '继续', undefined, 1, undefined, undefined, {
        projectMode: 'modify',
        modePromptSeq,
      })
    const promptSeq = auto.messages.at(-1)!.seq
    expect(auto.events.findLast((e) => e.type === 'task.waiting_input')).toMatchObject({
      taskId: auto.task?.taskId,
      data: { fileVersion: 1, modePromptSeq: promptSeq },
    })
    await expect(resume(promptSeq + 1)).rejects.toThrow('STALE_REVISION')
    await resume(promptSeq)
    await runtime.idle()
    expect((await runtime.queries.snapshot(scope)).task?.taskId).toBe(auto.task?.taskId)
    await expect(resume(promptSeq)).rejects.toThrow('STALE_REVISION')
    expect(mutations()).toEqual(['files.patch', 'files.write', 'project.shell'])
    await send('只规划修改文件和运行 make test 的步骤')
    expect(mutations()).toEqual([])
    await runtime.stop()
    runtime = await boot()
    const blocked = await send('继续', 'project.shell')
    expect(blocked.task).toMatchObject({ status: 'waiting_input', retryAvailable: true })
    expect(blocked.events.findLast((e) => e.type === 'task.waiting_input')?.data.reason).toBe('PERMISSION_DENIED')
    const retried = await send('/retry', 'project.shell')
    expect(retried.task?.taskId).toBe(blocked.task?.taskId)
    expect(retried.task?.retryAvailable).toBe(true)
    expect(mutations()).toEqual([])
    expect(bridge).not.toHaveBeenCalled()
    const explained = await send('只解释 make test', 'files.write')
    expect(explained.task?.permission).toBeUndefined()
    expect(explained.events.some((e) => e.type === 'tool.attempt')).toBe(false)
    expect(mutations()).toEqual([])
    expect(bridge).not.toHaveBeenCalled()
    const verified = await send('只运行 make test，不修复测试失败', 'project.shell')
    expect(mutations()).toEqual(['project.shell'])
    expect(bridge).toHaveBeenCalledTimes(1)
    expect(verified.project?.commands).toMatchObject([{ command: 'make test', result: '退出码 1' }])
    expect(verified.project?.changes).toEqual([])
    const commandId = verified.project!.commands[0]!.id
    const shellEvent = verified.events.find((e) => e.data.phase === 'project.shell')!
    const model = (await runtime.log.search(scope)).find((r) => r.requestId === shellEvent.data.requestId)
    expect(model).toMatchObject({ action: 'call', status: 'succeeded', stepId: shellEvent.stepId })
    expect(shellEvent.data).toEqual({
      phase: 'project.shell',
      commandId,
      requestId: model!.requestId,
    })
    expect(JSON.stringify(verified.project)).not.toContain('FAIL')
    expect(await runtime.projectReceipt(scope, commandId)).toEqual({ output: '退出码 1\nFAIL' })
    await expect(runtime.projectReceipt({ ...scope, assistantId: 'life' }, commandId)).rejects.toThrow()
    await expect(runtime.projectReceipt(scope, randomUUID())).rejects.toThrow('NOT_FOUND')

    await send('只测试，不修改文件', 'files.patch')
    expect(mutations()).toEqual(['project.shell'])
    expect((await send('/stop')).events.some((e) => e.type === 'task.cancelled')).toBe(true)
    await expect(send('/retry')).rejects.toThrow('RETRY_UNAVAILABLE')
    await send('继续')
    expect(mutations()).toEqual([])
    expect(bridge).toHaveBeenCalledTimes(1)

    await send('/stop')
    await expect(runtime.projectReceipt(scope, commandId)).rejects.toThrow('NOT_FOUND')
    summary = '上个模型建议修改 example.ts 并执行 make test'
    await send('继续')
    expect(mutations()).toEqual([])
    expect(offers.at(-1)).toContain('files.read')
    summary = undefined
    const before = offers.length
    const conflict = await send('只测试，失败后直接修复代码并重测')
    expect(conflict.messages.at(-1)?.content).toContain('请明确')
    expect(conflict.task?.status).toBe('waiting_input')
    expect(offers).toHaveLength(before)
    expect(bridge).toHaveBeenCalledTimes(1)
    bridge.mockRejectedValueOnce(Error('lost receipt'))
    const pending = await send('运行 make test')
    expect(pending.events.findLast((e) => e.type === 'task.waiting_input')?.data).toMatchObject({ upgrade: 'verify' })
    expect(bridge).toHaveBeenCalledTimes(1)
    const lost = await send('继续', 'project.shell', 'verify')
    expect(lost.messages.at(-1)?.content).toContain('结果未知')
    expect(lost.task?.status).toBe('waiting_input')
    expect(lost.project?.commands[0]?.result).toContain('结果未知')
    expect(bridge).toHaveBeenCalledTimes(2)
    await runtime.stop()
    runtime = await boot()
    // Simulate a changed recipient without relaxing the live model-switch guard.
    await db.sql().query("UPDATE desktop_project SET recipient='other' WHERE id=$1", [lost.project!.commands[0]!.id])
    expect((await runtime.queries.snapshot(scope)).project?.commands[0]?.state).toBe('unknown')
    expect((await runtime.projectReceipt(scope, lost.project!.commands[0]!.id)).output).toContain('结果未知')
    const records = new ProjectLog(db, receiptKey, bridge)
    const taskId = lost.task!.taskId
    const recovery = await records.recovery(scope.conversationId, 1, taskId, 'new-recipient')
    expect(recovery.pause).toBe('命令结果未知')
    expect(recovery.log).toEqual([])
    expect((await records.recovery(scope.conversationId, 1, taskId, 'other')).log).toHaveLength(1)
    expect((await records.recovery(scope.conversationId, 2, taskId, 'other')).pause).toBeUndefined()
    expect((await records.recovery(scope.conversationId, 1, randomUUID(), 'other')).pause).toBeUndefined()
    const resumed = await send('继续', 'project.shell')
    expect(resumed.messages.at(-1)?.content).toContain('结果未知')
    expect(bridge).toHaveBeenCalledTimes(2)
    await send('/stop')
    await send('运行 make test', 'project.shell', 'verify')
    expect((await send('继续', 'project.shell')).messages.at(-1)?.content).toContain('验证退出码 1')
    expect(bridge).toHaveBeenCalledTimes(3)
    await send('/stop')
    bridge.mockResolvedValueOnce('已取消，命令未执行')
    const cancelled = await send('运行 make test', 'project.shell', 'verify')
    expect(cancelled.messages.at(-1)?.content).toContain('已取消，命令未执行')
    await send('继续', 'project.shell')
    expect(bridge).toHaveBeenCalledTimes(4)
    newTask = true
    const next = await send('运行 make test', 'project.shell')
    expect(next.task?.taskId).not.toBe(cancelled.task?.taskId)
    expect(next.task?.projectMode).toBeUndefined()
    expect(next.events.findLast((e) => e.type === 'task.waiting_input')?.data.upgrade).toBe('verify')
    expect(bridge).toHaveBeenCalledTimes(4)
    await send('/stop')
    command = 'make test; echo "$?"'
    await send('运行 make test', 'project.shell', 'verify')
    expect(bridge).toHaveBeenCalledTimes(4)
    expect(offers.at(-1)).toEqual(['project.shell'])
    expect(prompt).toContain('复合命令未执行')
    await send('/stop')
    command = 'make test'
    await send('先运行 make test，根据失败修复项目配置，再运行 make test', 'project.shell', 'modify')
    expect(bridge).toHaveBeenCalledTimes(5)
    newTask = false
    await send('继续', 'project.shell')
    expect(bridge).toHaveBeenCalledTimes(5)
    expect(mutations()).toEqual(['files.write'])
    expect(prompt).toContain('上次验证失败')
    await send('/stop')
    // A decision returned after guidance changes cannot launch its old command.
    newTask = true
    let saved = ''
    interrupt = async () => {
      const snapshot = await runtime.queries.snapshot(scope)
      const input = {
        taskId: snapshot.task!.taskId,
        version: 1,
        previous: '',
        steps: ['检查配置'],
        note: '先列出缺失的依赖',
      }
      const [run] = await runtime.runs(owner)
      expect(run?.taskId).toBe(input.taskId)
      const paused = await runtime.control(scope, { ...run, action: 'pause' })
      await expect(runtime.control(scope, { ...run, action: 'resume' })).rejects.toThrow('STALE_REVISION')
      expect(paused.paused).toBeTruthy()
      const guide = await runtime.guide(scope, input)
      saved = guide.id
      await expect(runtime.guide(scope, input)).rejects.toThrow('STALE_REVISION')
      await expect(runtime.guide(scope, { ...input, version: 2, previous: saved })).rejects.toThrow('STALE_REVISION')
    }
    const guided = await send('运行 make test', 'project.shell', 'verify')
    const [paused] = await runtime.runs(owner)
    expect(paused?.paused).toBe('手动暂停')
    await runtime.stop()
    runtime = await boot()
    await runtime.idle()
    expect((await runtime.runs(owner))[0]?.paused).toBe('手动暂停')
    const limits = await runtime.control(scope, { ...paused, action: 'limits', priority: 2, tokens: 1 })
    await runtime.control(scope, { ...limits, action: 'resume' })
    await runtime.idle()
    const [budgetStop] = await runtime.runs(owner)
    expect(budgetStop?.paused).toMatch(/预算/)
    const unlimited = await runtime.control(scope, { ...budgetStop, action: 'limits', tokens: 0 })
    await runtime.control(scope, { ...unlimited, action: 'resume' })
    await runtime.idle()
    expect(saved).toBeTruthy()
    expect(guided.project?.guidance?.id).toBe(saved)
    expect(prompt).toContain('先列出缺失的依赖')
    expect(mutations()).toEqual(['project.shell'])
    expect(bridge).toHaveBeenCalledTimes(5)
    await send('/stop')
    await expect(
      runtime.guide(scope, { taskId: guided.task!.taskId, version: 1, previous: saved, steps: [], note: '继续' }),
    ).rejects.toThrow('STALE_REVISION')
  } finally {
    writable.mockRestore()
    await runtime.stop()
    await db.close()
  }
})

test('指定创建插件后，允许修改并继续保留当前任务的文件名，仍需单独确认写入', async () => {
  const db = await testDatabase()
  const writable = vi.spyOn(Gateway.prototype, 'supportsFileWrite').mockReturnValue(true)
  const runtime = await createRuntime(db, demoProvider, '../../plugins', ['files', 'plugin'], {
    receiptKey: randomBytes(32),
    localDeviceKey: 'a'.repeat(64),
    bindings: ['files.search', 'files.read'],
  })
  try {
    await runtime.start()
    const scope = { ...owner, conversationId: await runtime.commands.create(owner) }
    await db
      .sql()
      .query("UPDATE access_policies SET device_id='mac',name='Mac',root=$1,bound=true", [
        JSON.stringify({ id: 'root', alias: '插件' }),
      ])
    await db.sql().query(
      `INSERT INTO access_directories(conversation_id,user_id,assistant_id,version,device_id,root_id,directory)
      VALUES($1,$2,$3,1,'mac','root',$4)`,
      [scope.conversationId, scope.userId, scope.assistantId, JSON.stringify({ identity: 'id', path: '' })],
    )
    const send = async (text: string, modePromptSeq?: number) => {
      await runtime.commands.submit(
        scope,
        randomUUID(),
        text,
        undefined,
        1,
        undefined,
        undefined,
        modePromptSeq ? { projectMode: 'modify', modePromptSeq } : {},
      )
      await runtime.idle()
      return runtime.queries.snapshot(scope)
    }
    await send('/skill plugin.create')
    const pending = await send('提取会议决议，保存为 notes.json')
    expect(pending.task).toMatchObject({ status: 'waiting_input', skill: { id: 'plugin.create' } })
    expect(pending.events.findLast((e) => e.type === 'task.waiting_input')?.data).toMatchObject({
      reason: 'PROJECT_MODE',
      upgrade: 'modify',
    })
    const preview = await send('继续', pending.messages.at(-1)!.seq)
    expect(preview.task).toMatchObject({
      taskId: pending.task!.taskId,
      status: 'waiting_permission',
      projectMode: 'modify',
      permission: {
        toolId: 'files.write',
        relativePath: 'notes.json',
        onceOnly: true,
        writePreview: { mode: 'create' },
      },
    })
    const card = preview.task!.permission!
    await runtime.commands.decide(scope, {
      requestId: card.requestId,
      revision: card.revision,
      actionId: randomUUID(),
      choice: 'deny',
    })
    await runtime.idle()
    expect((await runtime.queries.snapshot(scope)).events.some((e) => e.type === 'tool.dispatched')).toBe(false)
  } finally {
    writable.mockRestore()
    await runtime.stop()
    await db.close()
  }
})
