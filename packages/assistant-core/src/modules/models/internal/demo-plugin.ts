import { pluginSaveRequest, projectIntent } from '@aria/contracts/project-intent'
import { isProjectContinuation } from '../../../platform/file-write-request.js'
import type { ChatMessage, Decision, ModelTool } from '../contract/index.js'

function currentRequest(messages: readonly ChatMessage[], writable: boolean) {
  const users = messages.filter((m) => m.role === 'user').map((m) => m.content.trim())
  const request = users.at(-1)?.split('\n\n本轮请求\n').at(-1) ?? ''
  if (!writable || !isProjectContinuation(request)) return request
  // The host has checked the original request. Recover its filename from this
  // task's actual messages only, never from a summary or tool output.
  const task = messages.find((m) => m.role === 'system' && m.content.startsWith('宿主任务记录'))
  if (!task) return ''
  const { goal } = JSON.parse(task.content.split('\n')[1]!)
  const origin = users.lastIndexOf(goal)
  if (origin < 0) return ''
  return users.slice(origin, -1).findLast((text) => !isProjectContinuation(text)) ?? ''
}

// Use the same complete example the skill supplies to connected models.
export function demoPlugin(
  instructions: string,
  messages: readonly ChatMessage[],
  tools: readonly ModelTool[],
): Decision {
  const example = instructions.match(/```json\n([\s\S]*?)\n```/u)
  if (!example) throw Error('INVALID_RESPONSE')
  const intro = '本地演示使用固定的会议决议插件。选择自己的模型后可以按需求生成插件。'
  const trial = '安装并启用后，发送「提取会议决议，已确定周五发布，宣传方案待定」，应分别列出决议和待定事项。'
  const last = messages.at(-1)
  if (last?.role === 'tool' && last.toolId === 'files.write' && JSON.parse(last.content).written === true)
    return { kind: 'finish', text: '已保存演示插件包 ' + last.params.relativePath + '。' + trial }

  const writable = tools.some((tool) => tool.id === 'files.write')
  const request = currentRequest(messages, writable)
  if (/^(?:请|帮我|请帮我)?(?:创建|制作|生成|新建|做|写)(?:一?个)?(?:Aria\s*)?插件[吧。！!]?$/iu.test(request))
    return {
      kind: 'ask',
      text: intro + '你想怎样获取示例？',
      options: [
        'JSON 插件包',
        '分文件源码',
        ...(tools.some((tool) => tool.id === 'files.search') ? ['保存为 briefnotes.json'] : []),
      ],
    }
  if (request.startsWith('分文件源码')) {
    const { files } = JSON.parse(example[1]!) as { files: { path: string; text: string }[] }
    const source = files.map(({ path, text }) => [path, '```' + path.split('.').at(-1), text, '```'].join('\n'))
    return { kind: 'finish', text: [intro, ...source, trial].join('\n\n') }
  }
  const save = projectIntent(request, 'auto', 'plugin.create').write ? pluginSaveRequest(request) : undefined
  const target = save?.match(
    /(?:保存为|另存为|保存到|导出为|输出到|写入|写到|save (?:it |the plugin )?as)\s*([\p{L}\p{N}_./-]+\.json)$/iu,
  )?.[1]
  const useDefault = save && /(?:保存|导出|插件包|本地|为文件|写入文件|(?:当前|所选|授权)的?目录)$/u.test(save)
  const path = target ?? (useDefault ? 'briefnotes.json' : undefined)
  if (path && writable)
    return {
      kind: 'call',
      toolId: 'files.write',
      params: { mode: 'create', relativePath: path, content: example[1] },
      providerCallId: 'demo_' + crypto.randomUUID(),
    }
  return {
    kind: 'finish',
    text: [
      intro,
      example[0],
      (save && !path
        ? '尚未写入文件。本地演示请用「保存为 notes.json」指定相对路径。'
        : save
          ? '尚未写入文件。请先选择会话目录，Mac 本机直连还需选择「允许修改」。也可以手动保存。'
          : '') +
        '将代码保存为 ' +
        (path ?? 'briefnotes.json') +
        '，在 Mac 本机的「插件开发 · 创建与调试」中检查。' +
        trial,
    ].join('\n\n'),
  }
}
