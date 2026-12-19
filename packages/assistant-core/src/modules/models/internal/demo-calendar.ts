import type { ChatMessage, Decision, ModelTool } from '../contract/index.js'

function number(text: string) {
  if (/^\d+$/.test(text)) return Number(text)
  const digit = (n: string) => '零一二三四五六七八九'.indexOf(n.replace('两', '二'))
  const [tens, units] = text.split('十')
  if (units === undefined) return digit(text)
  return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0)
}
const datePattern = /\d{4}-\d\d-\d\d|今天|明天|后天/g
const period = /早上|上午|下午|晚上|中午/g
const clockPattern = /(\d{1,2}|[零一二两三四五六七八九十]{1,3})(?:[:：](\d\d)|点(半|\d{1,2})?)/g
const lengthPattern = /(\d+|[一二两三四五六七八九十]{1,3}|半)个?(小时|分钟)/g
function eventTitle(text: string) {
  const quoted = [...text.matchAll(/[「“"]([^」”"]+)[」”"]/gu)].at(-1)
  if (quoted) return quoted[1]!.trim()
  const stripped = text
    .replace(datePattern, '')
    .replace(period, '')
    .replace(clockPattern, '')
    .replace(lengthPattern, '')
  const title = [
    ...stripped.matchAll(
      /(?:标题(?:改为|为|是)?|用来|安排|创建日程|留(?:出)?(?:一段时间|时间)?)\s*(?:一个|的)?\s*([^，。！,]+)/gu,
    ),
  ].at(-1)
  return title?.[1]?.trim()
}
// 离线入口只生成候选参数，授权、确认和回执由宿主管理。
export function demoCalendar(messages: readonly ChatMessage[], tools: readonly ModelTool[]): Decision {
  const task = messages.find((m) => m.role === 'system' && m.content.startsWith('宿主任务记录'))
  const { goal, calendarOrigin } = task ? JSON.parse(task.content.split('\n').slice(1).join('\n')) : { goal: '' }
  const users = messages.filter((m) => m.role === 'user').map((m) => m.content)
  const origin = users.lastIndexOf(goal)
  const turns = origin < 0 ? [goal, users.at(-1) ?? ''] : users.slice(origin)
  const text = turns.join('，')
  const ask = (text: string): Decision => ({ kind: 'ask', text })
  const when = [...text.matchAll(datePattern)].at(-1)?.[0]
  if (!when) return ask('请告诉我日期，例如明天或 2027-01-05。')
  const reference =
    calendarOrigin && !turns.slice(1).join('，').match(datePattern) ? Date.parse(calendarOrigin) : Date.now()
  const date = when.includes('-')
    ? when
    : new Date(reference + 28800000 + ['今天', '明天', '后天'].indexOf(when) * 86400000).toISOString().slice(0, 10)
  const part = [...text.matchAll(period)].at(-1)?.[0]
  const clock = [...text.matchAll(clockPattern)].at(-1)
  const busy = /空闲|有空|查.*日历|空档/.test(text) && !/安排|创建|预留|预约|留一段时间/.test(text)
  if (!part && !clock && !busy) return ask('想安排在几点，或哪个时段？')
  const span = [...text.matchAll(lengthPattern)].at(-1)
  if (!span && !busy) return ask('你想留多长时间？')
  const duration = span ? (span[1] === '半' ? 30 : number(span[1]!) * (span[2] === '小时' ? 60 : 1)) : 30
  const pad = (v: number) => String(v).padStart(2, '0')
  let h = clock ? number(clock[1]!) : part === '下午' ? 14 : part === '晚上' ? 18 : part === '中午' ? 12 : 9
  if (h < 12 && ['下午', '晚上', '中午'].includes(part ?? '')) h += 12
  const start = date + 'T' + pad(h) + ':' + pad(Number(clock?.[2] ?? (clock?.[3] === '半' ? 30 : (clock?.[3] ?? 0))))
  const title = eventTitle(text)
  if (!busy && !title) return ask('日程标题是什么？请用「」标出标题。')
  const toolId = busy ? 'calendar.free_busy' : 'calendar.create'
  if (!tools.some((t) => t.id === toolId)) return ask('请检查服务端是否启用了对应的日历工具。')
  return {
    kind: 'call',
    toolId,
    providerCallId: 'demo_' + crypto.randomUUID(),
    params: {
      start,
      duration,
      ...(busy ? {} : { title }),
      ...(!clock
        ? {
            until:
              date +
              'T' +
              (part === '上午' || part === '早上' ? '12' : part === '晚上' ? '22' : part === '中午' ? '14' : '18') +
              ':00',
          }
        : {}),
    },
  }
}
