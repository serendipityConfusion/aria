import { lookup } from 'node:dns'
import { lookup as resolve } from 'node:dns/promises'
import { isIP, type LookupFunction } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent, ProxyAgent } from 'undici'

const host = (url: URL) => url.hostname.replace(/^\[|\]$/g, '')
function publicIP(address: string) {
  return ipaddr.process(address).range() === 'unicast'
}

// 地址仅由管理端配置或内置实现指定。对直连和代理连接，在 socket 实际使用的 lookup 上检查每个地址。
export function endpoint(raw: string, privateOrigins: readonly string[], proxy = false) {
  const url = URL.parse(raw)
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['https:', 'http:'].includes(url.protocol) ||
    (proxy && url.pathname !== '/')
  )
    throw Error('INVALID_ENDPOINT')
  const privateOK = privateOrigins.includes(url.origin)
  const name = host(url)
  if (
    !privateOK &&
    ((url.protocol !== 'https:' && !proxy) ||
      name === 'localhost' ||
      name.endsWith('.localhost') ||
      (isIP(name) && !publicIP(name)))
  )
    throw Error('ENDPOINT_DENIED')
  return { url, privateOK }
}
const safeLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err || !addresses.length || addresses.some((a) => !publicIP(a.address)))
      return callback(err ?? Error('ENDPOINT_DENIED'), '', 0)
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0]!.address, addresses[0]!.family)
  })
}

export function outbound(target: ReturnType<typeof endpoint>, proxy?: ReturnType<typeof endpoint>, auth?: string) {
  // The model transport owns response deadlines, including long SSE idle intervals.
  const limits = { headersTimeout: 0, bodyTimeout: 0 }
  const dispatcher = proxy
    ? new ProxyAgent({
        ...limits,
        uri: proxy.url.href,
        ...(auth ? { token: 'Basic ' + Buffer.from(auth).toString('base64') } : {}),
        proxyTls: proxy.privateOK ? {} : { lookup: safeLookup },
        proxyTunnel: true,
      })
    : new Agent({ ...limits, connect: target.privateOK ? {} : { lookup: safeLookup } })
  const transport: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url))
    if (parsed.origin !== target.url.origin) throw Error('ENDPOINT_DENIED')
    // CONNECT 的目标由管理员代理解析，先拒绝本机可解析到内部地址的目标。
    if (proxy && !target.privateOK && !isIP(host(parsed))) {
      const ips = await resolve(host(parsed), { all: true })
      if (!ips.length || ips.some((a) => !publicIP(a.address))) throw Error('ENDPOINT_DENIED')
    }
    const options = { ...init, redirect: 'error' as const, dispatcher }
    try {
      return await fetch(parsed, options as unknown as RequestInit)
    } catch (e) {
      if (proxy && !init?.signal?.aborted) throw Error('PROXY_UNAVAILABLE')
      throw e
    }
  }
  return {
    transport,
    close: async () => {
      await dispatcher.destroy()
    },
  }
}
