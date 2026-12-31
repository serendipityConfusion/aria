import { test, expect } from 'vitest'
import { createServer, type RequestListener } from 'node:http'
import { once } from 'node:events'
import { connect } from 'node:net'
import { configuredProvider } from './config.js'

async function listen(fn?: RequestListener) {
  const server = createServer(fn)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  return { server, port: address.port, url: 'http://127.0.0.1:' + address.port }
}
const base = { ARIA_MODEL_MODE: 'anthropic', ARIA_ANTHROPIC_API_KEY: 'test-key' }
test('入口配置错误时阻止启动，私有地址必须逐个放行', () => {
  for (const env of [
    { ...base, ARIA_ANTHROPIC_TEMPERATURE: '1.5' },
    { ...base, ARIA_ANTHROPIC_TEMPERATURE: 'invalid' },
    { ARIA_MODEL_MODE: 'anthropic' },
    { ...base, ARIA_ANTHROPIC_BASE_URL: 'http://127.0.0.1:123/v1' },
    { ...base, ARIA_ANTHROPIC_PROXY: 'http://user:test@localhost:123' },
    { ...base, ARIA_ANTHROPIC_CONTEXT_WINDOW: '2048', ARIA_ANTHROPIC_MAX_OUTPUT_TOKENS: '2048' },
    { ...base, ARIA_ANTHROPIC_PROXY_AUTH: 'foo:bar' },
    { ...base, ARIA_ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1?key=foo' },
  ]) {
    expect(() => configuredProvider(env)).toThrow()
  }
  expect(configuredProvider({}).profileId).toBe('unconfigured')
})
for (const format of ['openai', 'anthropic'] as const) {
  test(format + ' 自定义前缀经带认证代理发送，代理失败不改用直连', async () => {
    const received: { path: string | undefined; key: string | undefined; proxy: string | undefined }[] = []
    let body = ''
    const model = await listen(async (req, res) => {
      for await (const chunk of req) body += chunk
      received.push({
        path: req.url,
        key: String(req.headers['x-api-key'] ?? req.headers.authorization),
        proxy: req.headers['proxy-authorization'],
      })
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify(
          format === 'openai'
            ? { choices: [{ finish_reason: 'stop', message: { content: '{}' } }] }
            : { stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] },
        ),
      )
    })
    const proxy = await listen()
    let auth: string | undefined
    let deny = false
    proxy.server.on('connect', (req, socket) => {
      auth = req.headers['proxy-authorization']
      if (deny) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        return
      }
      const upstream = connect(model.port, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
        upstream.pipe(socket).pipe(upstream)
      })
      socket.on('error', () => upstream.destroy())
      upstream.on('error', () => socket.destroy())
      socket.on('close', () => upstream.destroy())
    })
    const prefix = 'ARIA_' + format.toUpperCase()
    const env = {
      ARIA_MODEL_MODE: format,
      ARIA_ALLOWED_PRIVATE_ORIGINS: model.url + ',' + proxy.url,
      [prefix + '_TEMPERATURE']: '0',
      [prefix + '_API_KEY']: 'test-key',
      [prefix + '_PROXY']: proxy.url,
      [prefix + '_PROXY_AUTH']: 'user:demo',
      [prefix + '_BASE_URL']: model.url + '/custom/v1/',
    }
    try {
      for (deny of [false, true]) {
        const provider = configuredProvider(env)
        try {
          const request = provider.request(
            'compact',
            [{ role: 'user', content: 'JSON' }],
            120,
            new AbortController().signal,
          )
          if (deny) await expect(request).rejects.toThrow()
          else expect(await request).toMatchObject({ kind: 'compact' })
        } finally {
          await provider.close?.()
        }
      }
      expect(auth).toEqual('Basic ' + Buffer.from('user:demo').toString('base64'))
      expect(JSON.parse(body)).toMatchObject({ temperature: 0 })
      expect(received).toEqual([
        {
          path: '/custom/v1/' + (format === 'openai' ? 'chat/completions' : 'messages'),
          key: format === 'openai' ? 'Bearer test-key' : 'test-key',
          proxy: undefined,
        },
      ])
    } finally {
      proxy.server.close()
      model.server.close()
    }
  })
}
test('拒绝重定向，入口标识包括模型、地址和代理，不包含密钥', async () => {
  let calls = 0
  const target = await listen((req, res) => {
    calls++
    res.writeHead(307, { location: '/other' })
    res.end()
  })
  const env = { ...base, ARIA_ANTHROPIC_BASE_URL: target.url + '/v1', ARIA_ALLOWED_PRIVATE_ORIGINS: target.url }
  const p = configuredProvider(env),
    other = configuredProvider({ ...env, ARIA_ANTHROPIC_BASE_URL: target.url + '/v2' })
  try {
    expect(p.recipient).not.toBe(other.recipient)
    expect(JSON.stringify(p)).not.toContain('test-key')
    await expect(p.request('compact', [], 200, new AbortController().signal)).rejects.toThrow()
    expect(calls).toBe(1)
  } finally {
    await p.close?.()
    await other.close?.()
    target.server.close()
  }
})
