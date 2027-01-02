import { test, expect } from 'vitest'
import { mkdtemp, readdir, mkdir, writeFile, readFile, rm, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openHost } from '../host.js'
import type { CodexResources, CodexProject, CodexSummary } from '@aria/contracts'
import { AccountChange } from './account.js'
import { approval } from './events.js'

// Simulate the account protocol without opening a browser, reading credentials or contacting a service.
const program = `#!/usr/bin/env node
const fs=require('node:fs')
const dir=process.env.CODEX_HOME
const record=s=>fs.appendFileSync(dir+'/activity',s+'\\n')
const emit=m=>console.log(JSON.stringify(m))
if(process.argv.slice(2).join(' ')==='debug models --bundled'){
 emit({models:[
  {slug:'first',multi_agent_reasoning_effort:'xhigh',supported_reasoning_levels:[{effort:'xhigh'},{effort:'max'},{effort:'ultra'}],base_instructions:'private-prompt'},
  {slug:'second',supported_reasoning_levels:[{effort:'max'},{effort:'ultra'},{effort:'persistent'}]}
 ]})
 process.exit(0)
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 const reply=result=>emit({id,result})
 const loginId='test-only'
 record(method)
 switch(method){
 case 'initialize': reply({});break
 case 'account/login/start':{
  const domain=fs.existsSync(dir+'/unsafe')?'auth.openai.com.example.org':'auth.openai.com'
  reply({type:'chatgpt',loginId,authUrl:'https://'+domain+'/oauth/authorize?state=fake'})
  const complete=(loginId,success)=>emit({method:'account/login/completed',params:{loginId,success}})
  setTimeout(()=>complete('different',false),10)
  if(!fs.existsSync(dir+'/pending'))setTimeout(()=>complete(loginId,true),60)
  break
 }
 case 'account/login/cancel':record('cancelled '+params.loginId);reply({status:'canceled'});break
 case 'account/logout':reply({});break
 case 'account/read':reply({account:{type:'chatgpt',email:'test@example.org',planType:'plus',userId:'private-id'}});break
 case 'config/read':{
  const custom=dir+'/defaults.json'
  if(fs.existsSync(custom)) reply({config:JSON.parse(fs.readFileSync(custom,'utf8'))})
  else if(fs.existsSync(params.cwd+'/project-defaults')) reply({config:{model:'second',model_reasoning_effort:'persistent'}})
  else reply({config:{model_provider:'mock',model:'custom',model_reasoning_effort:'ultra',mcp_servers:{demo:{command:'private-command'}}}});break
 }
 case 'skills/list':reply({data:[{cwd:params.cwds[0],skills:[{enabled:false,name:'disabled',path:'/disabled'}]}]});break
 case 'model/list':reply({data:[{model:params.cursor?'second':'first',isDefault:!!params.cursor,defaultReasoningEffort:params.cursor?'high':'medium',supportedReasoningEfforts:[{reasoningEffort:'ultra'}]},{model:'hidden',hidden:true}],nextCursor:params.cursor?null:'more'});break
 }
})
`
async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'aria-profile-')))
  const binary = join(home, 'codex.cjs')
  await writeFile(binary, program, { mode: 0o700 })
  const codexHome = join(home, 'local')
  await mkdir(codexHome)
  return {
    native: { home, codexHome, binary },
    finish: () => rm(home, { recursive: true, force: true, maxRetries: 5 }),
  }
}
test('只允许官方登录地址，匹配登录回执，并取消尚未完成的登录', async () => {
  const { native, finish } = await setup()
  const urls: string[] = []
  const open = async (url: string) => {
    urls.push(url)
  }
  try {
    await new AccountChange('one', native, open).run('login')
    expect(urls).toHaveLength(1)
    await writeFile(join(native.codexHome, 'pending'), '')
    const pending: AccountChange = new AccountChange('one', native, async () => pending.cancel())
    await pending.run('login')
    expect(await readFile(join(native.codexHome, 'activity'), 'utf8')).toContain('cancelled test-only')
    await writeFile(join(native.codexHome, 'unsafe'), '')
    await expect(new AccountChange('one', native, open).run('login')).rejects.toThrow('CODEX_ACCOUNT')
    expect(urls).toHaveLength(1)
  } finally {
    await finish()
  }
})
test('发送前只读当前配置的模型和强度，不启动对话或加载其他资源', async () => {
  const { native, finish } = await setup()
  const data = join(native.home, 'data')
  await mkdir(data)
  const host = await openHost(data, '../../plugins', '1'.repeat(64), randomBytes(32), native)
  const defaults = (body: object) => host.request({ assistant: 'main', url: 'agent/defaults', method: 'POST', body })
  try {
    await expect(defaults({ profile: '../other' })).rejects.toThrow('INVALID_MESSAGE')
    await expect(defaults({ profile: 'local', path: native.home })).rejects.toThrow('INVALID_MESSAGE')
    const config = join(native.codexHome, 'defaults.json')
    await writeFile(
      config,
      JSON.stringify({
        model: 'first',
        model_reasoning_effort: 'ultra',
        model_provider: 'custom',
        model_providers: { custom: { wire_api: 'responses', http_headers: { private: 'secret' } } },
      }),
    )
    const local = () => defaults({ profile: 'local' })
    const ultra = { model: 'first', effortPreset: 'ultra', effectiveEffort: 'xhigh' }
    expect(await Promise.all([local(), local()])).toEqual([ultra, ultra])
    expect((await readFile(join(native.codexHome, 'activity'), 'utf8')).trim().split('\n')).toEqual([
      'initialize',
      'initialized',
      'config/read',
    ])
    expect(await defaults({ profile: 'aria' })).toEqual({ model: 'custom', effortPreset: 'ultra', effectiveEffort: '' })
    const catalog = await host.request({
      assistant: 'main',
      url: 'agent/models',
      method: 'POST',
      body: { profile: 'local' },
    })
    expect(catalog).not.toHaveProperty('gateways')
    expect(catalog).toMatchObject({
      provider: 'custom',
      wireApi: 'openai-responses',
      defaultModel: 'first',
      defaultEffort: 'ultra',
      models: [{ id: 'first', ultraEffort: 'xhigh' }, { id: 'second' }],
    })
    expect(JSON.stringify(catalog)).not.toContain('secret')
    expect(await readFile(join(native.codexHome, 'activity'), 'utf8')).not.toMatch(/account|skills|thread/)
    await writeFile(config, '{}')
    expect(await local()).toEqual({ model: 'second', effortPreset: 'high', effectiveEffort: 'high' })
    await writeFile(config, JSON.stringify({ model: 'first' }))
    expect(await local()).toEqual({ model: 'first', effortPreset: 'medium', effectiveEffort: 'medium' })
    expect(await readdir(join(data, 'workspaces'))).toEqual([])
    expect(await host.request({ assistant: 'main', url: 'agent/list', method: 'GET' })).toMatchObject({ items: [] })
  } finally {
    await host.close()
    await finish()
  }
})
test('独立配置按主机隔离，账号操作不更改本机配置，资源只暴露必要字段', async () => {
  const { native, finish } = await setup()
  const path = join(native.home, 'project'),
    data = join(native.home, 'data')
  await mkdir(path)
  await mkdir(data)
  const host = await openHost(data, '../../plugins', '1'.repeat(64), randomBytes(32), native)
  const req = <T = unknown>(url: string, body: object = {}, dir?: string) =>
    host.request({ assistant: 'main', url: 'agent/' + url, method: 'POST', body }, dir) as Promise<T>
  try {
    const { grant } = await req<CodexProject>('project', {}, path)
    await expect(req('create', { grant, profile: '../other', confirm: true })).rejects.toThrow('INVALID_MESSAGE')
    const { id } = await req<CodexSummary>('create', { grant, profile: 'aria', confirm: true })
    expect(await req('poll', { id })).toMatchObject({ profile: 'aria' })
    await writeFile(join(path, 'project-defaults'), '')
    expect(await req('defaults', { id })).toEqual({
      model: 'second',
      effortPreset: 'persistent',
      effectiveEffort: 'disabled',
    })
    await rm(join(path, 'project-defaults'))
    const catalog = await req<CodexResources>('resources', { id })
    expect(catalog.account).toEqual({ type: 'chatgpt', email: 'test@example.org', plan: 'plus' })
    expect(catalog.models.map((m) => m.id)).toEqual(['first', 'second'])
    expect(catalog.skills.map((s) => s.name)).toEqual(['writing.polish', 'plugin.create'])
    expect(JSON.stringify(catalog)).not.toContain('aria_finish')
    expect(catalog.defaultModel).toBe('custom')
    expect(catalog.defaultEffort).toBe('ultra')
    expect(catalog.models.map((m) => m.ultraEffort)).toEqual(['xhigh', 'max'])
    expect(catalog.models[0]?.efforts).toEqual(['ultra'])
    expect(JSON.stringify(catalog)).not.toContain('private-')
    await expect(req('logout', { id })).rejects.toThrow('FORBIDDEN')
    await req('logout', { id, confirm: true })
    const isolated = join(data, 'codex-agent')
    expect((await stat(isolated)).mode & 0o777).toBe(0o700)
    expect(await readFile(join(isolated, 'activity'), 'utf8')).toContain('account/logout')
    await expect(stat(join(native.codexHome, 'activity'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await host.close()
    await finish()
  }
})
test('MCP 只接受展示过的非敏感基础字段，拒绝 URL、越界数值和非法选项', () => {
  const form = (properties: object, required: string[] = [], extra: object = {}) =>
    approval(
      {
        id: 1,
        method: 'mcpServer/elicitation/request',
        params: {
          serverName: 'demo',
          mode: 'form',
          message: '确认选项',
          requestedSchema: { type: 'object', properties, required },
          ...extra,
        },
      },
      { entries: [], truncated: false },
    )
  expect(form({}, [], { mode: 'url' })).toBeUndefined()
  expect(form({ api_key: { type: 'string' } })).toBeUndefined()
  expect(form({ x: { type: 'array' } })).toBeUndefined()
  expect(form({ x: { type: 'string', format: 'password' } })).toBeUndefined()
  const request = form(
    {
      count: { type: 'integer', minimum: 1, maximum: 5 },
      confirm: { type: 'boolean' },
      choice: { type: 'string', enum: ['a', 'b'] },
      note: { type: 'string' },
    },
    ['count', 'choice'],
  )!
  expect(request.reply(false, [])).toEqual({ action: 'decline', content: null, _meta: null })
  for (const values of [
    ['6', 'true', 'a', ''],
    ['1', 'yes', 'a', ''],
    ['2', 'false', 'c', ''],
    ['', '', 'a', ''],
  ])
    expect(() => request.reply(true, values)).toThrow('INVALID_MESSAGE')
  expect(request.reply(true, ['2', 'false', 'a', ''])).toEqual({
    action: 'accept',
    content: { count: 2, confirm: false, choice: 'a' },
    _meta: null,
  })
})
