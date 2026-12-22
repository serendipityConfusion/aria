// The real WKWebView, packaged Node runtime and Codex CLI, with a temporary profile and loopback model.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const cwd = new URL('./src-tauri/', import.meta.url)
const binary = execFileSync(
  'cargo',
  ['build', '--locked', '--example', 'chat_smoke', '--message-format=json-render-diagnostics'],
  { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .find((x) => x.target?.name === 'chat_smoke' && x.executable).executable
const dir = await mkdtemp(join(tmpdir(), 'aria-agent-wk-'))
const requests = []
const gateways = []
const toolOutput = (request, callId) =>
  JSON.stringify(request.input.find((x) => x.type === 'function_call_output' && x.call_id === callId)) ?? ''
// Codex may open a browser on its own when plugin/install discovers OAuth.
// Allow one registration for settings, then keep OAuth offline until the install receipt.
let oauthEnabled = true
let browserRequests = 0
let registrations = 0
const server = createServer(async (req, res) => {
  if (!req.url.endsWith('/responses')) {
    const origin = 'http://127.0.0.1:' + server.address().port
    const reply = (value, status = 200) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (req.url.startsWith('/authorize')) browserRequests++
    if (req.url === '/register') registrations++
    if (!oauthEnabled) return reply({}, 404)
    if (req.url === '/mcp') {
      res.setHeader(
        'WWW-Authenticate',
        'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource"',
      )
      return reply({ error: 'invalid_token' }, 401)
    }
    if (req.url.startsWith('/.well-known/oauth-protected-resource'))
      return reply({ resource: origin + '/mcp', authorization_servers: [origin] })
    if (req.url.startsWith('/.well-known/oauth-authorization-server'))
      return reply({
        issuer: origin,
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
        registration_endpoint: origin + '/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
      })
    if (req.url === '/register') {
      oauthEnabled = false
      let data = ''
      for await (const chunk of req) data += chunk
      return reply({ ...JSON.parse(data), client_id: 'wk-test' }, 201)
    }
    return res.writeHead(404).end()
  }
  let body = ''
  for await (const chunk of req) body += chunk
  const payload = JSON.parse(body)
  if (req.url === '/custom/v1/responses') {
    gateways.push({ payload, auth: req.headers.authorization })
    const item =
      gateways.length === 1
        ? { type: 'function_call', name: 'aria_probe', call_id: 'call_probe', arguments: '{"value":"ok"}' }
        : gateways.length === 2
          ? {
              type: 'function_call',
              id: 'fc_read',
              name: 'exec_command',
              call_id: 'call_read',
              arguments: JSON.stringify({ cmd: 'cat fixture.txt', login: false }),
            }
          : gateways.length === 9
            ? {
                type: 'function_call',
                id: 'fc_blocked',
                call_id: 'call_blocked',
                name: 'aria_files_list',
                arguments: '{}',
              }
            : gateways.length >= 5 && gateways.length <= 7
              ? {
                  type: 'function_call',
                  id: 'fc_device_' + gateways.length,
                  call_id: 'call_device_' + gateways.length,
                  name: ['aria_files_list', 'aria_files_read', 'aria_files_write'][gateways.length - 5],
                  arguments: JSON.stringify(
                    gateways.length === 5
                      ? {}
                      : {
                          relativePath: 'weekly.txt',
                          ...(gateways.length === 7 ? { mode: 'append', content: ' 已完成' } : {}),
                        },
                  ),
                }
              : {
                  type: 'message',
                  id: 'msg_gateway_' + gateways.length,
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: '本机模型测试完成', annotations: [] }],
                }
    const response = { id: 'resp_gateway_' + gateways.length, status: 'completed', output: [item] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ])
      res.write('data: ' + JSON.stringify(event) + '\n\n')
    return res.end()
  }
  const n = requests.push(payload)
  const id = 'resp_' + n
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  emit('response.created', { response: { id, status: 'in_progress', output: [] } })
  const marker = body.match(/<!--aria-[a-f0-9]+:/)?.[0]
  const answer = [
    '日常问答完成',
    '规划已完成' + (marker ? '\n' + marker + 'preference:我习惯先看结论-->' : ''),
    '',
    '临时任务完成',
    '解释完成',
    '',
    '',
    '已跳过授权，暂时无法读取报告',
    '等待中断',
    '已接手续聊',
  ][n - 1]
  const install = n === 6
  const connect = n === 7
  if (install) oauthEnabled = false
  if (connect) oauthEnabled = toolOutput(payload, 'call_install').includes('已安装并启用')
  const item =
    install || connect
      ? {
          type: 'function_call',
          id: install ? 'fc_install' : 'fc_setup',
          name: 'aria_extensions',
          call_id: install ? 'call_install' : 'call_setup',
          arguments: JSON.stringify(
            install
              ? {
                  action: 'install_plugin',
                  name: 'aria-in-chat',
                  reason: '读取今天的报告需要访问测试服务，目前缺少读取工具。',
                }
              : { action: 'connect_mcp', name: 'chat_mcp' },
          ),
        }
      : n === 3
        ? {
            type: 'function_call',
            id: 'fc_01',
            name: 'exec_command',
            call_id: 'call_01',
            arguments: JSON.stringify({
              cmd: 'printf denied > denied.txt',
              login: false,
              sandbox_permissions: 'require_escalated',
              justification: '审批测试',
            }),
          }
        : {
            type: 'message',
            id: 'msg_' + n,
            role: 'assistant',
            content: [{ type: 'output_text', text: answer, annotations: [] }],
            status: 'completed',
          }
  emit('response.output_item.added', {
    output_index: 0,
    item: item.type === 'function_call' ? item : { ...item, status: 'in_progress', content: [] },
  })
  if (item.type === 'message')
    emit('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: answer })
  if (n === 9) return // The UI waits for this delta before interrupting.
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', {
    response: {
      id,
      status: 'completed',
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  })
  res.end()
})
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = String(server.address().port)
  const skillDir = join(dir, 'skills', 'aria-wk')
  await mkdir(skillDir, { recursive: true })
  await writeFile(
    join(skillDir, 'SKILL.md'),
    '---\nname: aria-wk\ndescription: Aria WK test.\n---\nARIA_WK_SKILL_PROOF',
  )
  await writeFile(
    join(dir, 'config.toml'),
    `model = "gpt-6.3-astra"
model_reasoning_effort = "ultra"
model_provider = "mock"
mcp_oauth_credentials_store="file"
[model_providers.mock]
name = "Mock"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[mcp_servers.aria_wk_demo]
url="http://127.0.0.1:${port}/mcp"
[analytics]
enabled = false
`,
  )
  const market = join(dir, 'market')
  const plugin = join(market, 'plugins', 'aria-wk-addon')
  await mkdir(join(market, '.agents/plugins'), { recursive: true })
  await mkdir(join(plugin, '.codex-plugin'), { recursive: true })
  await mkdir(join(plugin, 'skills/check'), { recursive: true })
  await writeFile(
    join(market, '.agents/plugins/marketplace.json'),
    JSON.stringify({
      name: 'aria-tests',
      plugins: [
        {
          name: 'aria-in-chat',
          source: { source: 'local', path: './plugins/aria-in-chat' },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Productivity',
        },
        {
          name: 'aria-wk-addon',
          source: { source: 'local', path: './plugins/aria-wk-addon' },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Productivity',
        },
      ],
    }),
  )
  await writeFile(
    join(plugin, '.codex-plugin/plugin.json'),
    JSON.stringify({ name: 'aria-wk-addon', version: '1.2.3', description: 'Aria test plugin', skills: './skills/' }),
  )
  await writeFile(
    join(plugin, 'skills/check/SKILL.md'),
    '---\nname: check\ndescription: WK test plugin skill\n---\nARIA_WK_PLUGIN_PROOF',
  )
  const chatPlugin = join(market, 'plugins', 'aria-in-chat')
  await mkdir(join(chatPlugin, '.codex-plugin'), { recursive: true })
  await writeFile(
    join(chatPlugin, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: 'aria-in-chat',
      version: '1.2.4',
      description: 'Aria chat fixture',
      mcpServers: './.mcp.json',
    }),
  )
  await writeFile(
    join(chatPlugin, '.mcp.json'),
    JSON.stringify({ mcpServers: { chat_mcp: { url: 'http://127.0.0.1:' + port + '/mcp' } } }),
  )
  execFileSync('codex', ['plugin', 'marketplace', 'add', market], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, CODEX_HOME: dir },
    timeout: 10000,
  })
  const child = spawn(binary, [], {
    cwd,
    env: {
      ...process.env,
      CODEX_HOME: dir,
      ARIA_TEST_PORT: port,
      ARIA_TEST_STANDALONE: '1',
      ARIA_TEST_CODEX_AGENT: '1',
      ARIA_TEST_MODEL_HOST: '127.0.0.1',
      ARIA_TEST_MODEL_PORT: port,
    },
    stdio: 'inherit',
    timeout: Number(process.env.ARIA_TEST_WK_TIMEOUT_MS) || 180000,
  })
  const [code, signal] = await once(child, 'exit')
  assert.equal(browserRequests, 0, 'The system browser visited the OAuth fixture')
  assert.equal(
    code,
    0,
    `WKWebView exited with ${signal ?? code}, model calls ${requests.length}, gateway calls ${gateways.length}`,
  )
  assert.equal(registrations, 2, 'One explicit OAuth request each from settings and chat')
  // Seven messages plus the command, installation and connection results.
  assert.equal(requests.length, 10)
  const transferred = JSON.stringify(requests[9].input)
  assert.match(transferred, /从交接会话继续/)
  assert.match(transferred, /测试自定义模型/)
  assert.doesNotMatch(transferred, /WK_ARIA_SCOPED_PROOF|WK_GATEWAY_FILE_PROOF|保留我的草稿|wk-test-only|<!--aria-/)
  assert.equal(gateways.length, 10)
  const blocked = gateways[9].payload.input.find(
    (x) => x.type === 'function_call_output' && x.call_id === 'call_blocked',
  )
  assert(JSON.stringify(blocked).includes('「文件检索」插件已停用'))
  assert(!JSON.stringify(blocked).includes('WK_ARIA_SCOPED_PROOF'))
  assert(!JSON.stringify(gateways[4].payload.input).includes('WK_ARIA_SCOPED_PROOF'))
  assert(!JSON.stringify(gateways[5].payload.input).includes('WK_ARIA_SCOPED_PROOF'))
  assert(
    gateways[5].payload.input.some(
      (x) =>
        x.call_id === 'call_device_5' && x.type === 'function_call_output' && JSON.stringify(x).includes('weekly.txt'),
    ),
  )
  assert(
    gateways[6].payload.input.some(
      (x) => x.type === 'function_call_output' && JSON.stringify(x).includes('WK_ARIA_SCOPED_PROOF'),
    ),
  )
  assert(
    gateways[7].payload.input.some(
      (x) =>
        x.call_id === 'call_device_7' && x.type === 'function_call_output' && JSON.stringify(x).includes('written'),
    ),
  )
  for (const { payload, auth } of gateways) {
    assert.equal(auth, 'Bearer wk-test-only')
    assert.equal(payload.model, 'gpt-6.3-astra')
    assert.equal(payload.store, false)
    assert(!JSON.stringify(payload).includes('wk-test-only'))
  }
  assert.deepEqual(
    gateways[0].payload.tools.map((t) => t.name),
    ['aria_probe'],
  )
  assert(!JSON.stringify(gateways[0].payload).includes('agent-project'))
  assert(JSON.stringify(gateways[1].payload.input).includes('测试自定义模型'))
  assert(!JSON.stringify(gateways[1].payload.input).includes('执行临时项目测试'))
  assert(!JSON.stringify(gateways[1].payload.input).includes('WK_GATEWAY_FILE_PROOF'))
  assert(
    gateways[2].payload.input.some(
      (x) =>
        x.type === 'function_call_output' &&
        x.call_id === 'call_read' &&
        JSON.stringify(x).includes('WK_GATEWAY_FILE_PROOF'),
    ),
  )
  for (const request of requests) assert.notEqual(request.text?.format?.type, 'json_schema')
  const [daily, plan, task, result, chat, setup, installed, receipt, resumed] = requests
  assert.equal(daily.reasoning?.effort, 'xhigh')
  assert.equal(gateways[1].payload.reasoning?.effort, 'xhigh')
  assert.equal(gateways[3].payload.reasoning?.effort, 'disabled')
  const input = (r) => JSON.stringify(r.input)
  const tools = (r) => JSON.stringify([r.tools, ...r.input.filter((x) => x.type === 'additional_tools')])
  assert(input(daily).includes('WK_PERSONAL_PIN') && input(daily).includes('WK_SHARED_ONCE'))
  assert(!JSON.stringify(gateways).includes('WK_SHARED_ONCE'))
  assert(!JSON.stringify([...requests, ...gateways]).includes('WK_PRIVATE_'))
  assert(input(daily).includes('先讨论这个问题') && input(daily).includes('保留原有事实'))
  assert(input(daily).includes('Handle the latest user message directly in this turn'))
  assert(input(plan).includes('先讨论这个问题') && input(plan).includes('讨论实施步骤'))
  assert(input(task).includes('规划已完成') && input(task).includes('就按这个做'))
  assert(input(task).includes('ARIA_WK_SKILL_PROOF'))
  assert(!input(plan).includes('ARIA_WK_PLUGIN_PROOF') && input(task).includes('ARIA_WK_PLUGIN_PROOF'))
  assert.equal(task.reasoning?.effort, 'high')
  assert(!tools(task).includes('aria_wk_demo'))
  assert(result.input.some((x) => x.type === 'function_call_output' && x.call_id === 'call_01'))
  assert(input(chat).includes('为什么这么改？'))
  assert(input(chat).includes('input_image'))
  assert(tools(daily).includes('aria_files_read') && tools(daily).includes('aria_calendar_create'))
  assert(tools(resumed).includes('aria_files_list') && tools(resumed).includes('aria_calendar_free_busy'))
  assert(tools(daily).includes('multi_agent_v1') || tools(daily).includes('collaboration'))
  assert(input(chat).includes('临时任务完成'))
  assert(!input(chat).includes('conversational assistant'))
  assert(tools(setup).includes('aria_extensions'))
  assert(input(setup).includes('请帮我读取测试服务中今天的报告'))
  assert(input(setup).includes('cannot be completed with available tools'))
  assert(input(setup).includes('Never recommend for convenience'))
  assert(tools(setup).includes('Required for proactive setup only'))
  const install = toolOutput(installed, 'call_install')
  const output = toolOutput(receipt, 'call_setup')
  assert(install.includes('已安装并启用') && output.includes('declinedOrExpired'))
  assert.doesNotMatch(install + output, /state=|http:\/\//)
  assert(input(resumed).includes('已跳过授权，暂时无法读取报告'))
  assert(tools(resumed).includes('aria_extensions'))
  assert(input(resumed).includes('解释完成'))
  assert(input(resumed).includes('执行临时项目测试'))
  console.log(
    'Codex Agent · WKWebView 验证通过。已验证本机网关探测、关联项目、原生读文件、授权目录时同步启用文件检索、取消时保持停用、拒绝记录、读取和确认追加写入。含交接首发共 7 条消息，10 次模型请求，其中 3 次回传工具结果，0 次预判。已验证设置和对话安装、MCP 授权取消、授权页零访问、技能、项目关联、审批、无模式切换、连续追问和停止。',
  )
} finally {
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
