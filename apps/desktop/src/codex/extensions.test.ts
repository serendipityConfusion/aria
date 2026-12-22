import { execFileSync } from 'node:child_process'
import { expect, test, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentServerStatus,
  CodexConnections,
  CodexConsent,
  CodexInstall,
  CodexMarketplace,
  CodexPluginPreview,
  CodexSnapshot,
} from '@aria/contracts'
import { openHost } from '../host.js'
import * as account from './account.js'
import { browserUrl } from './resources.js'

const mock = `#!/usr/bin/env node
const fs=require('node:fs')
const dir=process.env.CODEX_HOME
const flag=x=>fs.existsSync(dir+'/'+x)
const emit=m=>console.log(JSON.stringify(m))
const link='https://chatgpt.com/apps/proof?state=hidden'
const app={id:'proof',name:'Test app',installUrl:link}
let turnId=''
const threadId='owner'
const notify=(method,p)=>emit({method,params:{threadId,turnId,...p}})
const finish=status=>notify('turn/completed',{turn:{id:turnId,status}})
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params:p,result}=JSON.parse(line)
 if(id==='setup'&&result&&(flag('replay')||flag('retry'))){
   emit({method:'item/tool/call',id:'repeated',params:{threadId,turnId,tool:'aria_extensions',callId:flag('retry')?'retry':'test',arguments:{action:'install_plugin',name:'proof'}}})
   return
 }
 if((id==='setup'||id==='repeated')&&result){
   fs.writeFileSync(dir+'/reply',JSON.stringify(result))
   finish('completed')
   return
 }
 const reply=result=>emit({id,result})
 const summary={id:'proof@test',name:'proof',version:'1',availability:'AVAILABLE',installPolicy:'AVAILABLE',
 source:{type:'remote'},installed:flag('installed'),enabled:flag('installed')}
 const market={name:'test',path:null,plugins:[summary,{...summary,id:'denied@test',name:'denied',availability:'DISABLED_BY_ADMIN'}]}
 switch(method){
 case 'initialize': reply({});break
 case 'plugin/list':case 'plugin/installed':reply({marketplaces:[market]});break
 case 'plugin/read':reply({plugin:{summary,marketplaceName:'test',description:'Proof',skills:[],
   apps:summary.installed?[]:[app],appTemplates:summary.installed?[{name:app.name,materializedAppIds:[app.id]}]:[],
   hooks:flag('changed')?[{eventName:'preToolUse',key:'private'}]:[],mcpServers:['demo']}});break
 case 'plugin/install':fs.writeFileSync(dir+'/installed',JSON.stringify(p));reply({appsNeedingAuth:[{...app,installUrl:null}]});break
 case 'app/read':reply({apps:p.appIds.includes('proof')?[app]:[]});break
 case 'app/list':reply({data:p.cursor?[{id:'disabled',name:'Test app',isEnabled:false,installUrl:link}]:[app,{id:'unsafe',name:'Unsafe',installUrl:'https://chatgpt.com.invalid/private'}],nextCursor:p.cursor?null:'next'});break
 case 'app/installed':reply({apps:[{id:'proof',enabled:true,callable:flag('callable')}]});break
 case 'config/read': reply({config:{}});break
 case 'model/list': reply({data:[]});break
 case 'skills/list': reply({data:[{cwd:p.cwds[0],skills:[]}]});break
 case 'account/read': reply({account:null});break
 case 'config/mcpServer/reload':reply({});break
 case 'thread/resume':
 case 'thread/start':
 if(p.ephemeral)reply({thread:{id:'temporary'},cwd:p.cwd})
 else reply({thread:{id:threadId},cwd:p.cwd,model:'mock',sandbox:{type:p.sandbox==='read-only'?'readOnly':'workspaceWrite',writableRoots:[],networkAccess:false},approvalPolicy:p.approvalPolicy,approvalsReviewer:'user'})
 break
 case 'turn/start':{
   turnId=p.clientUserMessageId
   const spec=JSON.parse(p.input[0].text)
   reply({turn:{id:turnId}})
   notify('turn/started',{turn:{id:turnId}})
   emit({method:'item/tool/call',id:'setup',params:{threadId,turnId,tool:'aria_extensions',callId:'test',namespace:null,...spec}})
   break
 }
 case 'turn/interrupt':reply({});finish('interrupted');break
 case 'mcpServerStatus/list':reply({data:[{name:'demo',pluginId:'proof@test',environmentId:'local',authStatus:'notLoggedIn',runtimeStatus:'authenticationRequired',toolsError:'hidden',httpOrigin:'https://server.test',httpUrl:'https://server.test/'+(flag('changed')?'changed':'hidden')}]});break
 case 'mcpServer/oauth/login':{
  if(p.environmentId!=='local'||p.threadId!=='temporary'||p.name!=='demo')process.exit(1)
  reply({authorizationUrl:flag('unsafe')?'file:///tmp/hidden':'https://login.test/oauth?state=hidden',loginId:'hidden-id'})
  const notify=(loginId,threadId,success)=>emit({method:'mcpServer/oauthLogin/completed',params:{name:'demo',threadId,loginId,success}})
  setTimeout(()=>notify('wrong','temporary',true),30)
  setTimeout(()=>notify('hidden-id','wrong',true),40)
  if(!flag('pending'))setTimeout(()=>notify('hidden-id','temporary',false),100)
  break
 }
 }
})`

async function fixture(binary?: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-extensions-')))
  const codexHome = join(home, 'profile')
  const data = join(home, 'data')
  await mkdir(data)
  await mkdir(codexHome)
  if (!binary) {
    binary = join(home, 'mock.cjs')
    await writeFile(binary, mock, { mode: 0o700 })
  }
  const host = await openHost(data, '../../plugins', '1'.repeat(64), randomBytes(32), { binary, home, codexHome })
  const req = <T = unknown>(name: string, body: object) =>
    host.request({ method: 'POST', assistant: 'main', url: 'agent/' + name, body }) as Promise<T>
  const create = (profile = 'local') => req<CodexSnapshot>('create', { workspace: 'scratch', profile })
  return {
    codexHome,
    req,
    create,
    close: async () => {
      await host.close()
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('插件按会话重新校验来源和组件，应用只打开官方链接并等待可调用状态', async () => {
  const open = vi.spyOn(account, 'openBrowser').mockResolvedValue(undefined)
  const { codexHome, req, create, close } = await fixture()
  try {
    const { id } = await create()
    const other = await create('aria')
    const market = await req<CodexMarketplace>('plugins', { id })
    const key = market.plugins[0]!.key
    expect(market.plugins[1]?.available).toBe(false)
    await expect(req('previewPlugin', { id, key: market.plugins[1]!.key })).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    await expect(req('previewPlugin', { id: other.id, key })).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    const preview = await req<CodexPluginPreview>('previewPlugin', { id, key })
    const input = { id, confirmation: preview.confirmation, confirm: true }
    await expect(req('installPlugin', { ...input, confirm: false })).rejects.toThrow('FORBIDDEN')
    await expect(req('installPlugin', { ...input, id: other.id })).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    await writeFile(join(codexHome, 'changed'), '')
    await expect(req('installPlugin', input)).rejects.toThrow('PLUGIN_PREVIEW_EXPIRED')
    const next = await req<CodexPluginPreview>('previewPlugin', { id, key })
    expect(next.hooks).toEqual(['preToolUse'])
    const result = await req<CodexInstall>('installPlugin', {
      id,
      confirmation: next.confirmation,
      confirm: true,
      marketplacePath: '/private',
      pluginName: 'other',
    })
    expect(JSON.parse(await readFile(join(codexHome, 'installed'), 'utf8'))).toEqual({
      remoteMarketplaceName: 'test',
      pluginName: 'proof',
      installAttemptId: expect.any(String),
    })
    expect(result.apps[0]).toMatchObject({ state: 'connect', origin: 'https://chatgpt.com' })
    const apps = await req<CodexConnections>('apps', { id })
    expect(apps.apps.map((a) => a.state)).toEqual(['connect', 'unknown', 'disabled'])
    expect(JSON.stringify([preview, next, result, apps])).not.toMatch(/hidden|private|invalid/)
    await expect(req('connectApp', { id, key: apps.apps[1]?.key, confirm: true })).rejects.toThrow('CODEX_LINK')
    const connect = { id, key: apps.apps[0]?.key, confirm: true, url: 'https://ignored.invalid' }
    await expect(req('connectApp', { ...connect, id: other.id })).rejects.toThrow('CODEX_LINK')
    await req('connectApp', connect)
    expect(open).toHaveBeenCalledExactlyOnceWith('https://chatgpt.com/apps/proof?state=hidden')
    await writeFile(join(codexHome, 'callable'), '')
    expect((await req<CodexConnections>('apps', { id })).apps[0]?.state).toBe('connected')
    await expect(req('connectApp', connect)).rejects.toThrow('CODEX_LINK')
  } finally {
    open.mockRestore()
    await close()
  }
}, 20000)

test('MCP 复核服务地址，隔离授权会话，忽略其他登录的回执并支持取消', async () => {
  for (const value of [
    'file:///tmp',
    'blob:https://chatgpt.com/invalid',
    'javascript:alert(1)',
    'https://a:b@host.test',
    'http://host.test',
    'http://localhost.test',
  ])
    expect(browserUrl(value)).toBeUndefined()
  const open = vi.spyOn(account, 'openBrowser').mockResolvedValue(undefined)
  const { codexHome, req, create, close } = await fixture()
  try {
    const { id } = await create()
    const other = await create()
    const isolated = await create('aria')
    const servers = await req<AgentServerStatus[]>('servers', { id })
    expect(servers[0]?.status).toBe('authenticationRequired')
    const key = servers[0]!.oauth!.key
    await writeFile(join(codexHome, 'changed'), '')
    await expect(req('prepareOAuth', { id, key })).rejects.toThrow('CODEX_OAUTH')
    await rm(join(codexHome, 'changed'))
    await writeFile(join(codexHome, 'unsafe'), '')
    await expect(req('prepareOAuth', { id, key })).rejects.toThrow('CODEX_OAUTH')
    await rm(join(codexHome, 'unsafe'))
    const consent = await req<CodexConsent>('prepareOAuth', { id, key })
    expect(consent.origin).toBe('https://login.test')
    expect(JSON.stringify([servers, consent])).not.toContain('hidden')
    expect(open).not.toHaveBeenCalled()
    await expect(req('plugins', { id: other.id })).rejects.toThrow('CODEX_BUSY')
    await req('plugins', { id: isolated.id })
    await expect(req('cancelOAuth', { id: other.id, key: consent.key })).rejects.toThrow('CODEX_OAUTH')
    await expect(req('authorize', { id, key: consent.key })).rejects.toThrow('FORBIDDEN')
    await expect(req('authorize', { id, key: consent.key, confirm: true })).rejects.toThrow('CODEX_OAUTH')
    expect(open).toHaveBeenCalledExactlyOnceWith('https://login.test/oauth?state=hidden')
    await writeFile(join(codexHome, 'pending'), '')
    const second = await req<CodexConsent>('prepareOAuth', { id, key })
    const opened = Promise.withResolvers<void>()
    open.mockImplementationOnce(async () => opened.resolve())
    const done = expect(req('authorize', { id, key: second.key, confirm: true })).rejects.toThrow('CODEX_OAUTH')
    await opened.promise
    await req('cancelOAuth', { id, key: second.key })
    await done
    await req('plugins', { id: other.id })
    await expect(req('authorize', { id, key: second.key, confirm: true })).rejects.toThrow('CODEX_OAUTH')
  } finally {
    open.mockRestore()
    await close()
  }
}, 20000)

// Real Codex owns PKCE, the callback listener and token storage. Both remote
// endpoints and the "browser" below are loopback-only, using a disposable home.
test.skipIf(!process.env.ARIA_TEST_CODEX_BIN).each(['settings', 'chat', 'plugin'])(
  '真实 Codex 从 %s 完成 MCP 授权，验证工具发现和对话内调用',
  async (source) => {
    const { codexHome, req, create, close } = await fixture(process.env.ARIA_TEST_CODEX_BIN)
    let origin = ''
    const plugin = source === 'plugin'
    const reason = '读取测试服务中的报告需要访问该服务，当前没有可用的读取工具。'
    let exchanged = false
    const model: any[] = []
    // Codex can launch a browser itself if plugin/install discovers OAuth.
    // Expose it only to the follow-up connect_mcp call after the install receipt.
    let oauthEnabled = !plugin
    let registrations = 0
    let browserRequests = 0
    const server = createServer(async (request, response) => {
      const reply = (data: unknown, status = 200) =>
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
      const path = request.url!
      let body = ''
      try {
        for await (const chunk of request) body += chunk
      } catch (error) {
        // Codex can close a temporary inventory client while its MCP
        // notifications are still in flight. Never parse a partial request.
        if (path === '/mcp' && request.aborted && (error as NodeJS.ErrnoException).code === 'ECONNRESET') return
        throw error
      }
      if (path === '/v1/responses') {
        const n = model.push(JSON.parse(body))
        const install = plugin && n === 1
        const item =
          install || n === (plugin ? 2 : 1)
            ? {
                type: 'function_call',
                name: 'aria_extensions',
                arguments: JSON.stringify(
                  install
                    ? { action: 'install_plugin', name: 'reports', reason }
                    : { action: 'connect_mcp', name: 'demo', ...(plugin && { reason }) },
                ),
                id: install ? 'fc_install' : 'fc1',
                call_id: install ? 'install' : 'setup',
              }
            : n === 3
              ? {
                  type: 'function_call',
                  id: 'fc3',
                  call_id: 'use_demo',
                  namespace: 'mcp__demo',
                  name: 'proof',
                  arguments: '{}',
                }
              : {
                  type: 'message',
                  id: 'msg' + n,
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'ok', annotations: [] }],
                }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        const emit = (type: string, fields: object) =>
          response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
        const id = 'resp_' + n
        emit('response.created', { response: { id, status: 'in_progress', output: [] } })
        emit('response.output_item.added', { output_index: 0, item })
        emit('response.output_item.done', { output_index: 0, item })
        emit('response.completed', {
          response: {
            id,
            status: 'completed',
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        })
        return response.end()
      }
      if (path.startsWith('/authorize')) browserRequests++
      if (path === '/register') registrations++
      if (!oauthEnabled) return reply({}, 404)
      if (path === '/mcp') {
        if (request.headers.authorization !== 'Bearer test-only') {
          response.setHeader(
            'WWW-Authenticate',
            'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource"',
          )
          return reply({ error: 'invalid_token' }, 401)
        }
        if (request.method !== 'POST') return reply({}, 405)
        const { method, id, params } = JSON.parse(body)
        if (id === undefined) return response.writeHead(202).end()
        if (method === 'tools/call' && params.name === 'proof')
          return reply({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ARIA_PROOF_OK' }] } })
        const result =
          method === 'initialize'
            ? {
                protocolVersion: params.protocolVersion,
                serverInfo: { name: 'demo', version: '1.0' },
                capabilities: { tools: {} },
              }
            : method === 'tools/list'
              ? { tools: [{ name: 'proof', description: 'Fixture', inputSchema: { type: 'object' } }] }
              : {}
        return reply({ jsonrpc: '2.0', id, result })
      }
      if (path.startsWith('/.well-known/oauth-protected-resource'))
        return reply({ resource: origin + '/mcp', authorization_servers: [origin] })
      if (path.startsWith('/.well-known/oauth-authorization-server'))
        return reply({
          issuer: origin,
          authorization_endpoint: origin + '/authorize',
          token_endpoint: origin + '/token',
          registration_endpoint: origin + '/register',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
        })
      if (path === '/register') {
        return reply({ ...JSON.parse(body), client_id: 'demo' }, 201)
      }
      if (path === '/token') {
        const args = new URLSearchParams(body)
        exchanged = args.get('code') === 'test-code' && args.has('code_verifier')
        return reply({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 })
      }
      return reply({}, 404)
    })
    const open = vi.spyOn(account, 'openBrowser').mockImplementation(async (href) => {
      const url = new URL(href)
      expect(url.origin).toBe(origin)
      const redirect = new URL(url.searchParams.get('redirect_uri')!)
      expect(redirect.hostname).toBe('127.0.0.1')
      redirect.searchParams.set('state', url.searchParams.get('state')!)
      redirect.searchParams.set('code', 'test-code')
      const response = await fetch(redirect, { redirect: 'manual', signal: AbortSignal.timeout(4000) })
      expect(response.ok).toBe(true)
      await response.text()
    })
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw Error()
      origin = 'http://127.0.0.1:' + address.port
      await writeFile(
        join(codexHome, 'config.toml'),
        `mcp_oauth_credentials_store="file"
model="gpt-5.4"
model_provider="mock"
[model_providers.mock]
name="mock"
base_url="${origin}/v1"
wire_api="responses"
${plugin ? '' : `[mcp_servers.demo]\nurl="${origin}/mcp"`}
[analytics]
enabled=false
`,
      )
      if (plugin) {
        const market = join(codexHome, 'market')
        const dir = join(market, 'plugins/reports')
        await mkdir(join(market, '.agents/plugins'), { recursive: true })
        await mkdir(join(dir, '.codex-plugin'), { recursive: true })
        await writeFile(
          join(market, '.agents/plugins/marketplace.json'),
          JSON.stringify({
            name: 'local-test',
            plugins: [
              {
                name: 'reports',
                source: { source: 'local', path: './plugins/reports' },
                policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
                category: 'Productivity',
              },
            ],
          }),
        )
        await writeFile(
          join(dir, '.codex-plugin/plugin.json'),
          JSON.stringify({
            name: 'reports',
            version: '1.0.0',
            description: 'Report reader',
            mcpServers: './.mcp.json',
          }),
        )
        await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { demo: { url: origin + '/mcp' } } }))
        execFileSync(process.env.ARIA_TEST_CODEX_BIN!, ['plugin', 'marketplace', 'add', market], {
          cwd: codexHome,
          env: { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome },
          timeout: 10000,
        })
      }
      const { id } = await create()
      const check = async () => (await req<AgentServerStatus[]>('servers', { id })).find((s) => s.name === 'demo')!
      const before = await check()
      if (plugin) expect(before).toBeUndefined()
      else expect(before.oauth?.origin).toBe(origin)
      if (source === 'settings') {
        const consent = await req<CodexConsent>('prepareOAuth', { id, key: before.oauth?.key })
        expect(consent.origin).toBe(origin)
        expect(open).not.toHaveBeenCalled()
        await req('authorize', { id, key: consent.key, confirm: true })
      } else {
        let s = await req<CodexSnapshot>('send', {
          id,
          messageId: randomUUID(),
          text: plugin ? '请读取测试服务中今天的报告' : '帮我授权 demo',
          revision: 0,
        })
        const steps: string[] = []
        while (['starting', 'running'].includes(s.status)) {
          const q = s.approvals[0]
          if (q && !q.extension) {
            expect(q.detail).toContain('proof')
            s = await req<CodexSnapshot>('decide', { id, key: q.key, accept: true, answers: [] })
          } else if (q && q.extension !== 'waiting') {
            if (plugin) expect(q.reason).toBe(reason)
            expect(open).not.toHaveBeenCalled()
            steps.push(q.extension!)
            if (plugin && q.extension === 'inspect') {
              expect(registrations).toBe(0)
              const receipt = model[1].input.find(
                (x: any) => x.type === 'function_call_output' && x.call_id === 'install',
              )
              expect(JSON.stringify(receipt)).toContain('已安装并启用')
              expect(JSON.stringify(receipt)).not.toMatch(/http:|test-only|test-code|state=/)
              oauthEnabled = true
            }
            if (q.extension === 'oauth') expect(q.detail).toContain(origin)
            s = await req<CodexSnapshot>('decide', { id, key: q.key, accept: true })
          } else s = (await req<CodexSnapshot>('poll', { id, revision: s.revision })) ?? s
        }
        expect(steps).toEqual(plugin ? ['install', 'inspect', 'oauth'] : ['inspect', 'oauth'])
        expect(s.status).toBe('completed')
        expect(open).toHaveBeenCalledTimes(1)
        expect(model).toHaveLength(plugin ? 4 : 2)
        const output = JSON.stringify(
          model[plugin ? 2 : 1].input.find((x: any) => x.type === 'function_call_output' && x.call_id === 'setup'),
        )
        expect(output).toContain('已授权并连接')
        expect(output).not.toMatch(/http:|test-only|test-code|state=/)
        expect(JSON.stringify(s)).not.toMatch(/test-only|test-code|state=/)
        if (!plugin) {
          s = await req<CodexSnapshot>('send', {
            id,
            revision: s.revision,
            messageId: randomUUID(),
            text: '请调用 demo 的 proof 工具',
          })
          while (['starting', 'running'].includes(s.status)) {
            const q = s.approvals[0]
            if (q) {
              expect(q.detail).toContain('proof')
              s = await req<CodexSnapshot>('decide', { id, key: q.key, accept: true, answers: [] })
            } else s = (await req<CodexSnapshot>('poll', { id, revision: s.revision })) ?? s
          }
          expect(s.status).toBe('completed')
        } else {
          expect(s.entries.filter((e) => e.kind === 'user')).toHaveLength(1)
          expect(JSON.stringify(model[0].input)).toContain('cannot be completed with available tools')
          expect(JSON.stringify(model[0].tools)).not.toContain('mcp__demo')
        }
        const use = model[2]
        const tools = JSON.stringify([use.tools, ...use.input.filter((x: any) => x.type === 'additional_tools')])
        expect(tools).toContain('aria_extensions')
        expect(tools).toContain('proof')
        expect(
          JSON.stringify(
            model.at(-1).input.find((x: any) => x.call_id === 'use_demo' && x.type === 'function_call_output'),
          ),
        ).toContain('ARIA_PROOF_OK')
      }
      expect(exchanged).toBe(true)
      const after = await check()
      expect(after).toMatchObject({ status: 'connected', tools: ['proof'] })
      expect(after.oauth).toBeUndefined()
      expect(registrations).toBe(1)
      expect(browserRequests).toBe(0)
    } finally {
      open.mockRestore()
      await close()
      await new Promise<void>((done) => {
        server.close(() => done())
        server.closeAllConnections()
      })
    }
  },
  30000,
)

test('对话中逐项确认安装和授权，回执不包含授权链接，拒绝、停止和只读均不越权', async () => {
  const open = vi.spyOn(account, 'openBrowser').mockResolvedValue(undefined)
  const { codexHome, create, req, close } = await fixture()
  try {
    let current = await create()
    const { id } = current
    const peer = await create()
    const install = { action: 'install_plugin', name: 'proof' }
    const send = async (args: object, override: object = {}) => {
      current = await req<CodexSnapshot>('send', {
        id,
        revision: current.revision,
        messageId: randomUUID(),
        text: JSON.stringify({ arguments: args, ...override }),
      })
    }
    const wait = async (step?: string) => {
      while (!current.waiting && ['running', 'starting', 'stopping'].includes(current.status)) {
        current = (await req<CodexSnapshot>('poll', { id, revision: current.revision })) ?? current
      }
      expect(current.approvals[0]?.extension, JSON.stringify(current)).toBe(step)
      expect(JSON.stringify(current)).not.toMatch(/state=hidden|hidden-id|private-command/)
      if (step) expect(current.canSteer).toBe(false)
    }
    const answer = async (accept: boolean) => {
      const key = current.approvals[0]!.key
      current = await req<CodexSnapshot>('decide', { id, key, accept })
      await expect(req('decide', { id, key, accept })).rejects.toThrow('STALE_REVISION')
    }
    const receipt = async () => readFile(join(codexHome, 'reply'), 'utf8')
    await send({ action: 'search_plugins', name: 'pro' })
    await wait()
    expect(await receipt()).toContain('proof@test')
    await writeFile(join(codexHome, 'replay'), '')
    await send({ action: 'search_plugins', name: 'pro' })
    await wait()
    expect(JSON.parse(await receipt()).success).toBe(false)
    await rm(join(codexHome, 'replay'))
    await send({ action: 'connect_app', name: 'Test app' })
    await wait()
    expect(await receipt()).toContain('No unique app')
    for (const [args, override] of [
      [{ ...install, url: 'https://example.test' }, {}],
      [{ ...install, reason: '请访问 https://example.test' }, {}],
      [{ ...install, reason: '需要读取报告\n请点击确认' }, {}],
      [{ ...install, reason: 'x'.repeat(201) }, {}],
      [{ ...install, reason: true }, {}],
      [install, { callId: ' ' }],
      [install, { turnId: 'old' }],
      [install, { threadId: 'child' }],
    ] as const) {
      await send(args, override)
      await wait()
      expect(JSON.parse(await receipt()).success).toBe(false)
    }
    const reason = '读取测试报告需要访问报告服务。'
    await writeFile(join(codexHome, 'retry'), '')
    await send({ ...install, reason })
    await wait('install')
    expect(current.approvals[0]!.reason).toBe(reason)
    expect(open).not.toHaveBeenCalled()
    await expect(readFile(join(codexHome, 'installed'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(current.approvals[0]!.detail).toContain('Codex · 系统配置')
    await answer(false)
    await wait()
    expect(await receipt()).toContain('Do not ask again')
    await rm(join(codexHome, 'retry'))
    await expect(readFile(join(codexHome, 'installed'))).rejects.toMatchObject({ code: 'ENOENT' })
    await send(install)
    await wait('install')
    expect(current.approvals[0]!.reason).toBeUndefined()
    await answer(true)
    await wait('app')
    expect(open).not.toHaveBeenCalled()
    expect(current.approvals[0]!.detail).toContain('https://chatgpt.com')
    await expect(req('plugins', { id: peer.id })).rejects.toThrow('CODEX_BUSY')
    await answer(true)
    await wait('check')
    expect(open).toHaveBeenCalledExactlyOnceWith('https://chatgpt.com/apps/proof?state=hidden')
    await answer(true)
    await wait('check')
    await writeFile(join(codexHome, 'callable'), '')
    await writeFile(join(codexHome, 'pending'), '')
    await answer(true)
    await wait('oauth')
    expect(current.approvals[0]!.detail).toContain('https://login.test')
    await answer(true)
    await wait('waiting')
    expect(open).toHaveBeenCalledTimes(2)
    await answer(false)
    await wait()
    expect(await receipt()).toContain('已安装并启用')
    expect(await receipt()).toContain('已确认可调用')
    expect(await receipt()).toContain('declinedOrExpired')
    expect(JSON.parse(await receipt()).success).toBe(true)
    expect(await receipt()).not.toContain('已停用')
    expect(await receipt()).not.toMatch(/https:|hidden|state=|confirmation/)
    await req('plugins', { id: peer.id })
    const installed = await readFile(join(codexHome, 'installed'), 'utf8')
    await send(install)
    await wait('inspect')
    await answer(false)
    await wait()
    expect(await receipt()).toContain('Test app · 已可调用')
    expect(await readFile(join(codexHome, 'installed'), 'utf8')).toBe(installed)
    expect(open).toHaveBeenCalledTimes(2)
    await send({ action: 'connect_mcp', name: 'demo' })
    await wait('inspect')
    await answer(true)
    await wait('oauth')
    const stale = current.approvals[0]!.key
    current = await req<CodexSnapshot>('stop', { id, runId: current.runId })
    await wait()
    await expect(req('decide', { id, key: stale, accept: true })).rejects.toThrow('STALE_REVISION')
    expect(open).toHaveBeenCalledTimes(2)
    current = await req<CodexSnapshot>('configure', {
      id,
      revision: current.revision,
      settings: { model: '', effort: '', disabled: [], permissions: 'read-only' },
    })
    await send(install)
    await wait()
    expect(JSON.parse(await receipt()).success).toBe(false)
  } finally {
    open.mockRestore()
    await close()
  }
}, 30000)
