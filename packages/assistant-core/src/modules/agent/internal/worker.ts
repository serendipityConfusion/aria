import { randomUUID } from 'node:crypto'
import type { Scope } from '../../../platform/scope.js'
import type { Queue } from './queue.js'

type Job = { done: Promise<void>; rerun: boolean; controller: AbortController }
type Handle = (scope: Scope, token: string, signal: AbortSignal) => Promise<boolean>

export class Worker {
  private selecting = new Set<string>()
  async configure(scope: Scope, commit: () => Promise<void>) {
    this.checkActive(scope)
    const key = scope.conversationId
    if (this.jobs.has(key) || this.closed) throw Error('MODEL_BUSY')
    this.selecting.add(key)
    try {
      await commit()
    } finally {
      this.selecting.delete(key)
      if (this.pending.delete(key)) this.wake(scope)
    }
  }
  private removing = new Set<string>()
  private jobs = new Map<string, Job>()
  private timer?: NodeJS.Timeout
  private closed = false
  private switching = false
  private pending = new Map<string, Scope>()
  // Keep one immutable model route for the entire lifetime of each active job.
  async changeModels(commit: () => Promise<void>) {
    if (this.jobs.size || this.switching || this.closed) throw Error('MODEL_BUSY')
    this.switching = true
    try {
      await commit()
    } finally {
      this.switching = false
      for (const scope of this.pending.values()) this.wake(scope)
      this.pending.clear()
    }
  }
  constructor(
    private queue: Queue,
    private handle: Handle,
    private limited = false,
  ) {}
  start() {
    const scan = async () => {
      for (const scope of await this.queue.due()) this.wake(scope)
    }
    this.timer = setInterval(() => void scan().catch(() => console.error('QUEUE_SCAN_FAILED')), 5000)
    this.timer.unref()
    return scan()
  }
  // 单实例调度。删除期间暂停扫描和重唤醒，等旧请求退出后再清理，避免迟到的摘要和请求日志。
  async remove(scope: Scope, work: () => Promise<void>) {
    const key = scope.conversationId
    this.checkActive(scope)
    this.removing.add(key)
    try {
      const job = this.jobs.get(key)
      job?.controller.abort()
      await job?.done
      await work()
    } catch (error) {
      this.removing.delete(key)
      this.wake(scope)
      throw error
    }
    this.removing.delete(key)
  }
  checkActive(scope: Scope) {
    if (this.switching || this.selecting.has(scope.conversationId)) throw Error('MODEL_BUSY')
    if (this.removing.has(scope.conversationId)) throw Error('DELETING')
  }
  wake(scope: Scope) {
    if (this.closed || this.removing.has(scope.conversationId)) return
    const key = scope.conversationId
    if (this.switching || this.selecting.has(key)) {
      this.pending.set(key, scope)
      return
    }
    const existing = this.jobs.get(key)
    if (existing) {
      existing.rerun = true
      return
    }
    const job: Job = { done: Promise.resolve(), rerun: false, controller: new AbortController() }
    this.jobs.set(key, job)
    job.done = this.run(scope, job)
      .catch(() => console.error('AGENT_WORKER_INTERRUPTED'))
      .finally(() => {
        this.jobs.delete(key)
        if (job.rerun) this.wake(scope)
        else this.priorities.delete(key)
      })
  }
  waitingForSlot(id: string) {
    return this.waiting.some((job) => job.id === id)
  }
  private slots = 0
  private waiting: { priority: number; id: string; resolve: () => void }[] = []
  private priorities = new Map<string, number>()
  prioritize(id: string, priority: number) {
    this.priorities.set(id, priority)
    for (const job of this.waiting) if (job.id === id) job.priority = priority
  }
  // Yield a slot after every step, including a batch of independent reads.
  private async execute(scope: Scope, token: string, signal: AbortSignal) {
    if (!this.limited) return this.handle(scope, token, signal)
    const id = scope.conversationId
    if (this.slots >= 2) {
      const acquired = await new Promise<boolean>((resolve) => {
        const waiter = {
          priority: this.priorities.get(id) ?? 0,
          id,
          resolve: () => {
            signal.removeEventListener('abort', abort)
            resolve(true)
          },
        }
        const abort = () => {
          this.waiting = this.waiting.filter((item) => item !== waiter)
          resolve(false)
        }
        this.waiting.push(waiter)
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      })
      if (!acquired) return false
    } else this.slots++
    try {
      return !signal.aborted && (await this.handle(scope, token, signal))
    } finally {
      const next = this.waiting.sort((a, b) => b.priority - a.priority).shift()
      if (next) next.resolve()
      else this.slots--
    }
  }
  private async run(scope: Scope, job: Job) {
    const token = randomUUID()
    if (!(await this.queue.claim(scope, token))) return
    const heartbeat = setInterval(() => {
      void this.queue
        .renew(scope, token)
        .then((ok) => {
          if (!ok) job.controller.abort()
        })
        .catch(() => job.controller.abort())
    }, 10_000)
    try {
      if (this.limited && !this.priorities.has(scope.conversationId)) {
        const priority = await this.queue.priority(scope)
        if (!this.priorities.has(scope.conversationId)) this.prioritize(scope.conversationId, priority)
      }
      while (!job.controller.signal.aborted) {
        job.rerun = false
        if (!(await this.execute(scope, token, job.controller.signal))) break
      }
    } finally {
      clearInterval(heartbeat)
      await this.queue.release(scope, token)
    }
  }
  interrupt(scope: Scope) {
    this.jobs.get(scope.conversationId)?.controller.abort()
  }
  async idle() {
    while (this.jobs.size) await Promise.all([...this.jobs.values()].map((job) => job.done))
  }
  async stop() {
    this.closed = true
    clearInterval(this.timer)
    for (const job of this.jobs.values()) job.controller.abort()
    await this.idle()
  }
}
