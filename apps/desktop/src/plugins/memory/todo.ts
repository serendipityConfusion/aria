import type { Runtime } from '@aria/assistant-core'
import type { PermissionAction, WriteAction, PersonalItem } from '@aria/contracts'

// A stable, private device scope per todo reuses the existing grants, calendar
// ledger, confirmation and crash recovery. Never send the todo to a model.
export async function scheduleTodo(
  tools: ReturnType<Runtime['codexTools']>,
  item: PersonalItem,
  body: Record<string, unknown>,
) {
  const previous = await tools.status()
  switch (body.op) {
    case 'status':
      break
    case 'plan': {
      if (item.done) throw Error('PERSONAL_CHANGED')
      if (
        previous.detail?.status === 'succeeded' ||
        previous.permission ||
        previous.write ||
        (previous.call && !['failed', 'cancelled'].includes(previous.detail?.status ?? ''))
      )
        break
      const { start, duration, reminder } = body
      if (
        typeof start !== 'string' ||
        !Number.isSafeInteger(duration) ||
        (reminder !== undefined && (typeof reminder !== 'number' || ![0, 5, 10, 15, 30, 60].includes(reminder)))
      )
        throw Error('INVALID_MESSAGE')
      const title = Array.from(item.text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim())
        .slice(0, 80)
        .join('')
      await tools.scheduleTodo({ start, duration, title }, item.version, reminder)
      break
    }
    case 'permission':
      if (previous.call?.turn !== item.version || !previous.permission) throw Error('STALE_REVISION')
      await tools.decide(body.action as PermissionAction)
      break
    case 'act': {
      const action = body.action as WriteAction
      if (!action || (action.choice === 'confirm' && (item.done || previous.call?.turn !== item.version)))
        throw Error('STALE_REVISION')
      await tools.act(action)
      break
    }
    default:
      throw Error('INVALID_MESSAGE')
  }
  const { detail, write, permission, offline } = body.op === 'status' ? previous : await tools.status()
  return { detail, write, permission, offline }
}
