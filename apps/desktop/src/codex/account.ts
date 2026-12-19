import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CodexRpc, type NativeCodex } from './rpc.js'

export const openBrowser = async (url: string) => {
  await promisify(execFile)('/usr/bin/open', [url], { timeout: 5000 })
}

// Only the dedicated Aria profile is mutable. Keep the callback URL and login ID in this process.
export class AccountChange {
  private client: CodexRpc
  private loginId = ''
  private cancelled = false
  private finish!: (ok: boolean) => void
  private result = new Promise<boolean>((resolve) => {
    this.finish = resolve
  })
  constructor(
    readonly owner: string,
    native: NativeCodex,
    private open = openBrowser,
  ) {
    this.client = new CodexRpc(
      native,
      native.codexHome,
      ({ id, method, params }) => {
        if (id !== undefined) this.client.unsupported(id)
        else if (method === 'account/login/completed' && this.loginId && params.loginId === this.loginId)
          this.finish(params.success === true)
      },
      () => this.finish(false),
    )
  }
  cancel() {
    this.cancelled = true
    this.finish(false)
  }
  async run(action: 'login' | 'logout') {
    const client = this.client
    const timer = setTimeout(() => this.finish(false), 95000)
    try {
      await client.initialize()
      if (action === 'logout') {
        await client.call('account/logout', {}, 10000)
        return
      }
      if (this.cancelled) return
      const result = await client.call('account/login/start', { type: 'chatgpt' }, 10000)
      if (result.type !== 'chatgpt' || !result.loginId) throw Error()
      this.loginId = result.loginId
      const url = new URL(result.authUrl)
      if (
        url.origin !== 'https://auth.openai.com' ||
        url.username ||
        url.password ||
        url.pathname !== '/oauth/authorize'
      )
        throw Error()
      if (!this.cancelled) await this.open(url.href)
      if (!(await this.result)) throw Error()
      this.loginId = ''
    } catch {
      if (this.loginId) await client.call('account/login/cancel', { loginId: this.loginId }, 3000).catch(() => {})
      if (!this.cancelled) throw Error('CODEX_ACCOUNT')
    } finally {
      clearTimeout(timer)
      await client.close()
    }
  }
  async close() {
    this.cancel()
    await this.client.close()
  }
}
