import { test, expect, vi } from 'vitest'
import type { Queue } from './queue.js'
import { Worker } from './worker.js'

test('desktop workers limit concurrent steps, prioritize pending jobs and cancel queued work', async () => {
  const queue = { claim: async () => true, release: async () => {}, priority: async () => 0 } as unknown as Queue
  const scope = (conversationId: string) => ({ conversationId, userId: 'user', assistantId: 'main' })
  const started: string[] = []
  const releases = new Map<string, () => void>()
  const worker = new Worker(
    queue,
    async ({ conversationId: id }) => {
      started.push(id)
      if (id === 'a' || id === 'b') await new Promise<void>((resolve) => releases.set(id, resolve))
      return false
    },
    true,
  )
  for (const key of ['a', 'b', 'c', 'd', 'e']) worker.wake(scope(key))
  await vi.waitFor(() => expect(worker.waitingForSlot('e')).toBe(true))
  worker.prioritize('d', 2)
  worker.interrupt(scope('e'))
  expect(started).toEqual(['a', 'b'])
  expect(worker.waitingForSlot('e')).toBe(false)
  releases.get('a')!()
  await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'd', 'c']))
  releases.get('b')!()
  await worker.stop()
})
