import { localCore, remote } from './api'
import { parallelReads } from './trace/parallel'
import { retryPlan } from './trace/timeline'
import { display } from './trace/display'
import { withoutAutomaticSkips } from './compaction'
import { setupMessage } from './Devices'
import { Check, ChevronDown, LoaderCircle, Minus, X } from 'lucide-react'
import { useState } from 'react'
import type { ModelAttempt, TimelineEvent } from '@aria/contracts'

export const reasons: Record<string, string> = {
  DEVICE_UPDATE_REQUIRED: '请升级 Mac 桌面端以使用此工具',
  PRECONDITION_CHANGED: '该时段已不可用，请换个时间',
  DEADLINE_PASSED: '已超过执行期限，日程未创建',
  NOT_EXECUTED: '核对完成，日程未创建',
  STALE_REVISION: '确认已过期或策略已改变，请重新提交',
  EDIT: '已作废原确认，请发送要修改的内容',
  CALENDAR_UNBOUND: '请在 Mac 上启动新版 Aria',
  CALENDAR_ACCESS_DENIED: 'macOS 未授予 Aria 日历完全访问权限',
  CALENDAR_RESTRICTED: '系统限制了日历访问',
  CALENDAR_ACCESS_TIMEOUT: '尚未完成 Mac 日历授权，请处理系统弹窗后重试',
  CALENDAR_UNAVAILABLE: '没有可用的目标日历',
  CALENDAR_CHANGED: '默认日历已改变，日程未创建',
  DEVICE_OFFLINE: '电脑尚未连接或策略未同步，请在电脑上线后继续',
  ROOT_CHANGED: '目录已变更，请重新选择会话目录或核对电脑绑定',
  FILE_TOO_LARGE: '文件超出本次处理预算，请按关键词检索需要的内容',
  AMBIGUOUS_PATH: '多个目录有同名文件，请用 find * 查看带目录名的完整相对路径后再读取',
  FILE_EXISTS: '文件已存在，未覆盖。请先读取文件，再提交修改。',
  FILE_CHANGED: '文件已变化，请重新读取并确认修改。',
  WRITE_FAILED: '无法保存文件，请检查目录权限和磁盘空间。',
  WRITE_NEEDS_FULL_TEXT: '模型只收到目标文件的摘录，已停止替换。请单独处理此文件或选用更大上下文的模型。',
  WRITE_UNCERTAIN: '未能确认写入结果，请先核对文件。系统不会自动重写。',
  FILE_NOT_FOUND: '未找到该文件，请核对相对路径',
  POLICY_CHANGED: '权限策略已更新，旧申请已取消',
  PERMISSION_EXPIRED: '授权申请已过期',
  ASSISTANT_CHANGED: '已切换助手，旧申请已取消',
  ACCESS_DENIED: '本对话的数据访问范围已改变，请新建对话',
  PERMISSION_DENIED: '工具未绑定或当前权限不允许，请检查设置',
  SEARCH_EXPIRED: '检索结果已失效，请重新检索',
  INVALID_SEARCH: '请在 grep 或 find 后输入 1 至 128 个字符的单行关键词',
  NOT_TEXT: '此文件不是可读取的 UTF-8 文本，可按名称查找并复制路径',
  INVALID_INPUT: '工具或参数不符合契约',
  PLUGIN_SHELL_FAILED: '本机命令失败，请检查程序安装、权限、输入和执行时限',
  PLUGIN_SCRIPT_FAILED: '脚本执行失败，请检查运行环境、依赖和资源限制',
  EXTERNAL_TOOL_FAILED: '外部工具请求失败，请检查接口地址与响应格式',
  INVALID_OUTPUT: '工具返回的数据无效',
  VERSION_MISMATCH: '工具版本已变更',
  AUDIT_FAILED: '操作记录保存失败，已暂停',
  MODEL_NETWORK: '模型网络连接失败，请检查网络或服务地址',
  PROXY_UNAVAILABLE: '模型代理无法连接',
  CONTEXT_TOO_LONG: '模型窗口不足，请压缩上下文或缩小输入',
  NETWORK: '工具网络异常',
  SUPERSEDED: '已收到补充，重新处理',
  CANCELLED: '已停止',
  INTERRUPTED: '服务重启，恢复处理',
  PROFILE_CHANGED: '入口已变更，已暂停',
  AUTH_FAILED: '模型入口认证失败',
  TIMEOUT: '模型请求超时',
  RATE_LIMITED: '模型入口繁忙',
  UNAVAILABLE: '模型入口暂时不可用',
  INVALID_SUMMARY: '摘要格式或引用的消息编号不符合要求',
  SUMMARY_TOO_LONG: '生成的摘要超过长度限制',
  TURN_TOO_LONG: '单轮消息过长，无法放入摘要模型的上下文',
  ACCESS_CHANGED: '压缩期间访问权限发生变化',
  MODEL_INPUT_LIMIT: '模型服务提示输入过长或消息过多（HTTP 400）',
  MODEL_TOOL_HISTORY: '模型服务拒绝了工具调用或推理历史格式（HTTP 400）',
  MODEL_PARAMETER: '模型服务拒绝了模型名称或请求参数（HTTP 400），请核对模型、推理强度和输出上限。',
  MODEL_BAD_REQUEST: '模型服务拒绝了请求（HTTP 400），请检查模型参数或缩短上下文。',
  REPEATED_TOOL_CALL: '模型重复请求工具，已暂停以避免重复执行。请补充要求或重试当前步骤。',
  INVALID_RESPONSE: '无法解析模型回复',
  BUDGET_EXCEEDED: '上下文过长，请缩短输入或手动压缩',
  SKILL_UNAVAILABLE: '技能已停用或有更新',
}
export const choices: Record<string, string> = {
  once: '仅本次',
  task: '本任务内',
  always: '持续允许',
  deny: '拒绝授权',
}
const modelStatus: Record<string, string> = {
  succeeded: '完成',
  sent: '处理中',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '中断',
}
export function ModelSummary({ request: r }: { request: ModelAttempt }) {
  return (
    <>
      {r.purpose === 'compact'
        ? '压缩模型'
        : r.purpose === 'selection'
          ? r.destination === 'local'
            ? '本地演示选读'
            : '文件选择模型'
          : r.purpose === 'intent'
            ? '意图模型'
            : '决策模型'}{' '}
      · {r.model}
      {r.reasoningEffort ? ' · 推理 ' + r.reasoningEffort : ''} · {r.destination === 'local' ? '本地' : r.destination} ·{' '}
      {modelStatus[r.status] ?? r.status}
      {r.messageSeqs.length > 0 && <div>引用消息 {r.messageSeqs.map((n) => '#' + n).join('、')}</div>}
      {r.resultRefs?.length > 0 && <div>使用 {r.resultRefs.length} 份工具结果</div>}
      {r.inputTokens !== null && (
        <div>
          输入 {r.inputTokens} / 输出 {r.outputTokens} tokens
        </div>
      )}
    </>
  )
}
function selectionTitle(last: TimelineEvent, read: number) {
  if (last.type === 'step.failed') {
    const reason = reasons[String(last.data.reason)] ?? '请重新检索'
    return read ? '续读判断失败，仅汇总已读文件 · ' + reason : '自动选读暂停 · ' + reason
  }
  if (last.type !== 'step.completed') return '正在判断是否需要读取更多文件'
  const count = Number(last.data.count)
  if (!count) return read ? '结束选读 · 已读 ' + read + ' 份文件' : '未选中相关文件，可更换关键词'
  return (read ? '继续读取' : '自动选读') + ' · ' + count + ' 份文件'
}

// A refusal shares its error code with policy failures. Match the decision to this call only.
export function refusal(events: readonly TimelineEvent[], stepId?: string) {
  const decision = events.findLast((e) => e.type === 'permission.decided' && (!stepId || e.stepId === stepId))
  if (decision?.data.choice !== 'deny' || !decision.data.callId) return
  const tool = events.find((e) => e.data.callId === decision.data.callId && e.data.toolId)
  return tool?.data.toolId === 'files.write' ? '已拒绝本次写入，文件未修改' : '已拒绝本次授权，操作未执行'
}

export function failureTitle(events: TimelineEvent[]) {
  const last = events.at(-1)!
  const result = events.find((e) => e.type === 'tool.result')
  const tool = events.find((e) => e.type === 'tool.call')
  const calendar = events.some((e) => String(e.data.toolId).startsWith('calendar.'))
  if (events[0]?.data.phase === 'file_selection') return selectionTitle(last, Number(last.data.read ?? 0))
  const reason = result?.data.code === 'WRITE_UNCERTAIN' ? 'WRITE_UNCERTAIN' : String(last.data.reason)
  if (reason === 'TIMEOUT' && events.some((e) => e.data.phase === 'project.shell')) return '项目命令执行超时'
  const declined = reason === 'PERMISSION_DENIED' && refusal(events, last.stepId)
  if (declined) return declined
  const blockedReport = events.find((e) => e.type === 'tool.denied' && e.data.target === 'device')
  const setup =
    blockedReport && reason === 'PERMISSION_DENIED'
      ? (setupMessage(blockedReport.data.reason) ??
        (calendar ? '请检查日历工具和访问权限' : '文件未读取，请检查设备连接和目录绑定'))
      : undefined
  const toolErrors: Record<string, string> = {
    TIMEOUT: '工具读取超时',
    RATE_LIMITED: '工具服务请求受限',
    UNAVAILABLE: '工具服务暂时不可用',
    RETRY_LIMIT: '工具服务要求的等待时间过长，已暂停',
    INTERRUPTED: '读取被中断，已暂停',
  }
  return calendar && reason === 'INVALID_INPUT'
    ? '请核对日程标题、未来日期和时长（5 至 480 分钟）'
    : (setup ?? (tool ? toolErrors[reason] : undefined) ?? reasons[reason] ?? '处理失败，请重试')
}

export function StepActivity({ events, requests }: { events: readonly TimelineEvent[]; requests: ModelAttempt[] }) {
  const steps = Map.groupBy(
    events.filter((e) => e.stepId),
    (e) => e.stepId!,
  )
  const attempts = Map.groupBy(requests, (r) => r.stepId)
  if (!steps.size) return <p className="activity-empty">暂无步骤记录</p>
  return Array.from(steps)
    .reverse()
    .map(([id, step]) => <Progress key={id} events={step} requests={attempts.get(id) ?? []} />)
}

export function stepInfo(events: TimelineEvent[]) {
  const first = events[0]!
  const last = events.at(-1)!
  const done = last.type === 'step.completed',
    failed = last.type === 'step.failed'
  const choice = events.find((e) => e.data.phase === 'decision')
  const tool = events.find((e) => e.type === 'tool.call')
  const result = events.find((e) => e.type === 'tool.result')
  const skillScript = /^cx_[0-9a-f]{20}\.script_[0-9a-f]{12}$/.test(String(tool?.data.toolId))
  const fileAction = (
    {
      'files.write': '写入文件',
      'files.list': '浏览目录',
      'files.stat': '查询属性',
      'files.count': '统计文件',
    } as Record<string, string>
  )[String(tool?.data.toolId)]
  const searching = !!fileAction || tool?.data.toolId === 'reports.search' || tool?.data.toolId === 'files.search'
  const calendar = events.some((e) => String(e.data.toolId).startsWith('calendar.'))
  const shell = String(tool?.data.toolId).startsWith('shell.')
  const operation = shell ? '命令' : calendar ? '日历' : searching ? (fileAction ?? '检索') : '读取'
  const writeEvents: Record<string, string> = {
    'write.prepared': '已核对空档，等待确认',
    'write.confirmed': '已确认，准备创建',
    'write.reconciling': '回执待核对',
    'write.invalidated': '原确认已作废',
    'write.reconciled': '核对已完成',
  }
  const ranking = first.data.phase === 'file_selection'
  const read = Number(last.data.read ?? 0)
  const selected = first.data.phase === 'selection'
  const resultStep = choice?.data.relation === 'result'
  const parallel = parallelReads(events)
  const title = ranking
    ? selectionTitle(last, read)
    : last.type === 'device.waiting'
      ? '等待电脑上线并同步策略'
      : last.type === 'permission.requested'
        ? tool?.data.toolId === 'files.write'
          ? '等待确认写入'
          : skillScript
            ? '等待确认运行脚本'
            : '等待授权'
        : failed
          ? failureTitle(events)
          : calendar
            ? result?.data.status === 'succeeded'
              ? String(result.data.summary ?? '日历操作完成')
              : (writeEvents[last.type] ??
                (last.type === 'tool.attempt' ? '正在创建日程' : '正在检查日历空档，首次使用请在 Mac 上允许访问'))
            : searching
              ? result?.data.status === 'succeeded'
                ? (fileAction ?? '本机检索') + ' · ' + String(result.data.summary ?? '已完成')
                : fileAction
                  ? '正在' + fileAction
                  : '正在检索授权目录'
              : skillScript
                ? result?.data.status === 'succeeded'
                  ? '技能脚本已运行'
                  : '正在运行技能脚本'
                : tool?.data.toolId === 'skill.reference'
                  ? result?.data.status === 'succeeded'
                    ? String(result.data.summary ?? '已读取技能参考资料')
                    : '正在读取技能参考资料'
                  : tool
                    ? String(
                        selected
                          ? tool.data.toolId === 'files.read'
                            ? '文件读取'
                            : '周报摘要'
                          : (choice?.data.skill ?? tool.data.toolId),
                      ) + (result?.data.status === 'succeeded' ? ' · 读取成功' : ' · 正在读取')
                    : resultStep
                      ? done
                        ? '已汇总工具结果'
                        : '正在汇总工具结果'
                      : choice?.data.mode === 'general'
                        ? '未匹配技能 · 通用问答'
                        : choice
                          ? '已加载 · ' + choice.data.skill
                          : '识别意图'
  return {
    title:
      shell && !failed
        ? last.type === 'permission.requested'
          ? '等待确认运行命令'
          : result
            ? '本机 Shell · ' +
              String(
                result.data.summary ??
                  (result.data.status === 'cancelled'
                    ? '已取消'
                    : result.data.status === 'succeeded'
                      ? '已收到回执'
                      : '运行失败'),
              )
            : '正在运行本机命令'
        : parallel && !failed && last.type !== 'device.waiting'
          ? parallel.title
          : title,
    parallel,
    first,
    last,
    done,
    failed,
    choice,
    tool,
    result,
    searching,
    operation,
    writeEvents,
    ranking,
    read,
    selected,
    resultStep,
  }
}
function Progress({ events, requests }: { events: TimelineEvent[]; requests: ModelAttempt[] }) {
  const [expanded, toggle] = useState(true)
  const {
    title,
    parallel,
    first,
    last,
    done,
    failed,
    choice,
    tool,
    result,
    searching,
    operation,
    writeEvents,
    ranking,
    read,
    selected,
    resultStep,
  } = stepInfo(events)
  const declined = result?.data.code === 'PERMISSION_DENIED' && refusal(events, last.stepId)
  const icon = ['device.waiting', 'permission.requested', 'write.prepared', 'write.reconciling'].includes(last.type) ? (
    <Minus />
  ) : failed ? (
    last.data.reason === 'SUPERSEDED' || declined ? (
      <Minus />
    ) : (
      <X />
    )
  ) : done ? (
    <Check />
  ) : (
    <LoaderCircle className="spin" />
  )
  const duration = Math.max(0, Date.parse(last.time) - Date.parse(first.time))
  return (
    <div className={'progress ' + (failed && !declined ? 'failed' : '')}>
      <button aria-expanded={expanded} onClick={() => toggle(!expanded)}>
        {icon}
        {title}
        {done && <small>{duration < 1000 ? duration + ' ms' : (duration / 1000).toFixed(1) + ' s'}</small>}
        <ChevronDown className={expanded ? 'up' : ''} />
      </button>
      {events
        .filter((e) => e.type === 'tool.denied')
        .map((e) => (
          <details className="tool-denied" key={e.seq}>
            <summary>{String(e.data.toolId)} · 未派发</summary>
            <p>
              {e.data.code === 'INVALID_INPUT' ? '参数未通过校验' : (setupMessage(e.data.reason) ?? '权限检查未通过')}
              ，未发送查询参数。策略版本 {String(e.data.policyRevision)}
            </p>
            <p>检查编号 {String(e.data.callId)}</p>
          </details>
        ))}
      {(expanded || (!done && !failed)) && (
        <ol>
          {ranking ? (
            <li>
              {last.data.candidates === undefined
                ? '根据本次请求、候选信息和已获授权的读取结果判断是否继续。'
                : read
                  ? '结合已读 ' + read + ' 份文件的正文或摘录，评估剩余 ' + String(last.data.candidates) + ' 份候选。'
                  : '根据本次请求和 ' + String(last.data.candidates) + ' 份可读候选的路径等信息选择，首轮不发送正文。'}
            </li>
          ) : choice?.data.relation === 'direct' ? (
            <li>按本轮输入调用本机工具</li>
          ) : selected ? (
            <li>校验选中文件的读取权限</li>
          ) : resultStep ? (
            <li>读取本次任务的工具回执</li>
          ) : (
            <li>识别意图 · {choice ? (choice.data.relation === 'new' ? '新请求' : '结合当前对话') : '处理中'}</li>
          )}
          {choice && !resultStep && (
            <li>检索技能 · {choice.data.skill ? String(choice.data.skill) : '未命中，使用通用模型'}</li>
          )}
          {requests.map((r, i) => (
            <li key={i}>
              <ModelSummary request={r} />
            </li>
          ))}
          {parallel?.rows.map((row, index) => (
            <li key={row.seq} title={row.id}>
              {index + 1}. {row.name} · {row.status}
            </li>
          ))}
          {tool && !parallel && <li>调用编号 {String(tool.data.callId)}</li>}
          {events.map((e) =>
            e.type === 'write.reconciled' && e.data.manual ? (
              <li key={e.seq}>用户已人工核对并结案</li>
            ) : writeEvents[e.type] ? (
              <li key={e.seq}>{writeEvents[e.type]}</li>
            ) : e.type === 'device.waiting' ? (
              <li key={e.seq}>等待电脑，尚未派发</li>
            ) : e.type === 'permission.requested' ? (
              <li key={e.seq}>已申请授权</li>
            ) : e.type === 'permission.decided' ? (
              <li key={e.seq}>用户选择 · {choices[String(e.data.choice)]}</li>
            ) : parallel && (e.type === 'tool.attempt' || e.type === 'device.accepted') ? null : e.type ===
              'tool.attempt' ? (
              <li key={e.seq}>
                {String(e.data.toolId)} ·{' '}
                {e.data.target === 'device' ? '个人电脑' : localCore && !remote ? '本机运行端' : '服务端'} · 第{' '}
                {Number(e.data.attempt)} 次
              </li>
            ) : e.type === 'device.accepted' ? (
              <li key={e.seq}>
                个人电脑已接收第 {Number(e.data.attempt)} 次{searching ? '检索' : '读取'}请求
              </li>
            ) : e.type === 'tool.retry' ? (
              <li key={e.seq}>
                {e.data.phase === 'dispatch'
                  ? '派发超时'
                  : e.data.phase === 'execution'
                    ? '执行超时'
                    : String(e.data.code)}
                ，{retryPlan(e.data.delayMs)}
              </li>
            ) : null,
          )}
          {!parallel && !declined && !!result?.data.summary && (
            <li>
              {operation}结果 · {String(result.data.summary)}
            </li>
          )}
          {!parallel && !declined && result && (
            <li>
              {result.data.status === 'succeeded'
                ? '结果已校验'
                : result.data.status === 'cancelled'
                  ? '已取消'
                  : operation + '失败 · ' + String(result.data.code)}
            </li>
          )}
          {done && !tool && !ranking && <li>{last.data.action === 'ask' ? '还需要补充信息' : '回复已生成'}</li>}
        </ol>
      )}
    </div>
  )
}

export function Timeline({
  events,
  activeFailure,
  renderMessage,
}: {
  events: readonly TimelineEvent[]
  activeFailure: number | undefined
  renderMessage: (n: number) => React.ReactNode
}) {
  const steps = Map.groupBy(events, (e) => e.stepId)
  return withoutAutomaticSkips(events).map((e) => {
    if (e.type === 'message.created') return <div key={e.seq}>{renderMessage(Number(e.data.messageSeq))}</div>
    if (e.type === 'task.waiting_input' && e.data.reason === 'SEARCH_EXPIRED')
      return (
        <p key={e.seq} className="notice">
          权限或目录已更新，请重新检索。
        </p>
      )
    if (e.type === 'task.waiting_input' && e.data.reason === 'PROFILE_CHANGED')
      return (
        <p className="notice" key={e.seq}>
          模型入口已变更，自动恢复已暂停。继续发送消息会将相关历史交给当前入口。若不希望传递历史，请新建对话。
        </p>
      )
    // The dock shows the current retry reason. Keep the historical notice
    // when the task resumes or the user moves on.
    if (e.seq === activeFailure) return null
    if (e.stepId && e.type === 'step.failed')
      return (
        <p key={e.seq} className="notice">
          {failureTitle(steps.get(e.stepId)!)}
        </p>
      )
    if (e.type === 'task.failed' && e.data.code === 'STEP_LIMIT')
      return (
        <p key={e.seq} className="error">
          已达到本轮处理步数上限，请缩小范围后再试。
        </p>
      )
    if (e.type === 'model.changed')
      return (
        <p className="notice" key={e.seq}>
          模型已切换 · {display(String(e.data.fromModel))} → {display(String(e.data.toModel))}
        </p>
      )
    if (e.type === 'command.executed' && e.data.command === 'compact') return null
    if (e.type === 'command.executed' && e.data.command === 'continue')
      return (
        <p className="notice" key={e.seq}>
          已继续执行
        </p>
      )
    if (e.type === 'command.executed')
      return (
        <p className="notice" key={e.seq}>
          已执行 /{String(e.data.command)} {String(e.data.skillId ?? '')}
        </p>
      )
    if (e.type === 'compact.started' && events.at(-1) === e)
      return (
        <p className="notice" key={e.seq}>
          正在压缩上下文…
        </p>
      )
    if (e.type === 'compact.completed' || e.type === 'compact.failed')
      return (
        <p className="notice" key={e.seq}>
          {e.type === 'compact.failed'
            ? '压缩失败，已保留原文 · ' + (reasons[String(e.data.reason)] ?? '请重试')
            : e.data.status === 'skipped'
              ? '暂无可压缩的历史'
              : '已压缩历史对话'}
        </p>
      )
    return null
  })
}
