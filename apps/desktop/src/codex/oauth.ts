import { randomUUID } from 'node:crypto'
import type { CodexConsent, CodexSettings } from '@aria/contracts'
import { openBrowser } from './account.js'
import { browserUrl, oauthTarget, serverInventory } from './resources.js'
import { CodexRpc, type NativeCodex } from './rpc.js'

// Each attempt owns a dedicated app-server and callback listener. This protocol
// has no cancellation method, so closing the process also ends a pending login.
export class McpAuthorization {
  private client: CodexRpc
  private target?: { threadId: string; name: string; loginId: string; url: URL }
  private opened = false
  private closed = false
  private closing?: Promise<void>
  private readonly token = randomUUID()
  private timer?: NodeJS.Timeout
  private result = Promise.withResolvers<boolean>()
  constructor(
    readonly owner: string,
    native: NativeCodex,
    private cwd: string,
    private release: () => void,
    private open = openBrowser,
  ) {
    this.client = new CodexRpc(
      native,
      cwd,
      ({ id, method, params: p }) => {
        if (id !== undefined) {
          this.client.unsupported(id)
          return
        }
        const t = this.target
        if (
          method === 'mcpServer/oauthLogin/completed' &&
          t &&
          this.opened &&
          t.name === p.name &&
          t.threadId === p.threadId &&
          t.loginId === p.loginId
        )
          this.result.resolve(p.success === true)
      },
      () => {
        void this.close()
      },
    )
  }
  matches(key: unknown) {
    return !this.closed && key === this.token
  }
  async prepare(key: unknown, scope: string, settings?: CodexSettings): Promise<CodexConsent> {
    try {
      await this.client.initialize()
      const { threadId, rows } = await serverInventory(this.client, this.cwd, settings)
      const server = rows.find((r) => typeof key === 'string' && oauthTarget(r, scope)?.key === key)
      if (
        !server ||
        rows.filter((x) => x.name === server.name).length !== 1 ||
        settings?.disabled.includes(server.name)
      )
        throw Error()
      const { name, environmentId } = server
      const { authorizationUrl, loginId } = await this.client.call(
        'mcpServer/oauth/login',
        { name, threadId, environmentId, timeoutSecs: 110 },
        20000,
      )
      const url = browserUrl(authorizationUrl)
      if (!url || typeof loginId !== 'string' || !loginId || this.closed) throw Error()
      this.target = { name, threadId, loginId, url }
      this.timer = setTimeout(() => void this.close(), 110000)
      return { name, key: this.token, origin: url.origin }
    } catch {
      await this.close()
      throw Error('CODEX_OAUTH')
    }
  }
  async authorize() {
    if (!this.target || this.closed || this.opened) throw Error('CODEX_OAUTH')
    this.opened = true
    try {
      await this.open(this.target.url.href)
      if (!(await this.result.promise)) throw Error()
    } catch {
      throw Error('CODEX_OAUTH')
    } finally {
      await this.close()
    }
  }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.result.resolve(false)
    return (this.closing ??= this.client.close().finally(this.release))
  }
}
