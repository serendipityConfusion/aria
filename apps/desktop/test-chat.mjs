import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer as createHttpServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const cwd = new URL('./src-tauri/', import.meta.url)
const binary = execFileSync(
  'cargo',
  ['build', '--locked', '--example', 'chat_smoke', '--message-format=json-render-diagnostics'],
  { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .find((entry) => entry.target?.name === 'chat_smoke' && entry.executable)?.executable
if (!binary) throw Error('未生成原生测试程序')
const socket = createServer()
socket.listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = String(socket.address().port)
await new Promise((resolve) => socket.close(resolve))
const dir = await mkdtemp(join(tmpdir(), 'aria-wkwebview-'))
// Opt in to exercise the Mac's LAN address without using a real model service.
const modelHost =
  process.env.ARIA_TEST_LAN === '1'
    ? Object.values(networkInterfaces())
        .flat()
        .find(
          (a) => a?.family === 'IPv4' && !a.internal && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(a.address),
        )?.address
    : '127.0.0.1'
if (!modelHost) throw Error('没有可用于本机直连测试的内网 IPv4 地址')
let sawInstalledSkill = false
let directCalls = 0
const personalInputs = []
let listCalls = 0
const chosenModels = []
const efforts = []
const codex = process.env.ARIA_TEST_MODEL_FORMAT === 'codex'
const responses = codex || process.env.ARIA_TEST_MODEL_FORMAT === 'openai-responses'
const gateway = createHttpServer(async (req, res) => {
  // Simulate a private gateway without CORS or browser preflight support.
  if (
    req.headers.origin ||
    req.headers.cookie ||
    req.headers.referer ||
    req.headers.authorization !== 'Bearer wk-native-key'
  ) {
    res.writeHead(401)
    res.end()
    return
  }
  if (req.method === 'GET' && req.url === (responses ? '/coding/v1/models' : '/v1/models')) {
    listCalls++
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ data: [{ id: 'aria-test-model' }, { id: 'aria-test-model' }] }))
    return
  }
  if (req.method !== 'POST' || req.url !== (responses ? '/coding/v1/responses' : '/v1/chat/completions')) {
    res.writeHead(404)
    res.end()
    return
  }
  let raw = ''
  for await (const part of req) raw += part
  const payload = JSON.parse(raw)
  const marker = raw.match(/<!--aria-[a-f0-9]+:/)?.[0]
  const reply = 'Mac 本机直连成功' + (marker ? '\n' + marker + 'preference:我习惯先看结论-->' : '')
  personalInputs.push({ pinned: raw.includes('WK_PERSONAL_PIN'), private: raw.includes('WK_PRIVATE_') })
  chosenModels.push(payload.model)
  efforts.push(responses ? payload.reasoning?.effort : payload.reasoning_effort)
  directCalls++
  if (codex) {
    const schema = payload.text?.format?.schema
    if (
      payload.stream !== true ||
      payload.store !== false ||
      payload.tools?.length ||
      !schema ||
      payload.client_metadata ||
      !payload.input?.every((item) => item.type === 'message') ||
      !payload.max_output_tokens
    ) {
      res.writeHead(400).end()
      return
    }
    const text = schema.properties.action
      ? schema.properties.action.enum.includes('aria_intent')
        ? { action: 'aria_intent', arguments_json: JSON.stringify({ keywords: [], relation: 'new' }) }
        : { action: 'aria_finish', arguments_json: JSON.stringify({ text: reply }) }
      : { text: 'OK' }
    const output = JSON.stringify(text)
    const item = {
      type: 'message',
      id: 'msg_mock',
      role: 'assistant',
      status: 'completed',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: output, annotations: [] }],
    }
    const response = {
      id: 'resp_mock',
      model: payload.model,
      status: 'completed',
      object: 'response',
      output: [item],
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        input_tokens_details: {},
      },
    }
    res.setHeader('Content-Type', 'text/event-stream')
    res.end(
      [
        { type: 'response.created', response: { ...response, output: [] } },
        { type: 'response.metadata', response_id: response.id, metadata: { gateway: 'fixture' } },
        { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: output },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ]
        .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
        .join(''),
    )
    return
  }
  if (responses) {
    const intent = payload.tools?.[0]?.name === 'aria_intent'
    const item = payload.tools
      ? {
          type: 'function_call',
          id: 'fc_test',
          call_id: 'call_test',
          name: intent ? 'aria_intent' : 'aria_finish',
          arguments: JSON.stringify(intent ? { keywords: [], relation: 'new' } : { text: reply }),
        }
      : { type: 'message', content: [{ type: 'output_text', text: 'OK' }] }
    if (payload.stream !== true || payload.store !== false || !Array.isArray(payload.input)) {
      res.writeHead(400).end()
      return
    }
    const events = [
      { type: 'response.output_item.added', item },
      ...(payload.tools
        ? [{ type: 'response.function_call_arguments.delta', item_id: item.id, delta: item.arguments }]
        : []),
      {
        type: 'response.completed',
        response: { status: 'completed', output: [item], usage: { input_tokens: 8, output_tokens: 6 } },
      },
    ]
    res.setHeader('Content-Type', 'text/event-stream')
    res.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''))
    return
  }
  if (!payload.tools) {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }))
    return
  }
  const intent = payload.tools[0].function.name === 'aria_intent'
  if (!intent && JSON.stringify(payload.messages).includes('按结论和待办整理会议记录')) sawInstalledSkill = true
  const fn = intent
    ? { name: 'aria_intent', arguments: JSON.stringify({ keywords: [], relation: 'new' }) }
    : { name: 'aria_finish', arguments: JSON.stringify({ text: reply }) }
  if (payload.stream) {
    res.setHeader('Content-Type', 'text/event-stream')
    const chunk = Buffer.from(
      'data: ' +
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, type: 'function', id: 'call', function: fn }] },
              finish_reason: 'tool_calls',
            },
          ],
        }) +
        '\r\n\r\n',
    )
    const split = chunk.indexOf(Buffer.from('本')) + 1
    res.write(chunk.subarray(0, split))
    setTimeout(() => res.end(Buffer.concat([chunk.subarray(split), Buffer.from('data: [DONE]\r\n\r\n')])), 25)
    return
  }
  res.setHeader('Content-Type', 'application/json')
  res.end(
    JSON.stringify({
      model: payload.model,
      choices: [
        { message: { tool_calls: [{ type: 'function', id: 'call', function: fn }] }, finish_reason: 'tool_calls' },
      ],
    }),
  )
})
gateway.listen(0, modelHost)
await once(gateway, 'listening')
if (process.env.ARIA_TEST_STANDALONE)
  execFileSync(process.execPath, ['apps/server/user-set.mjs', 'wk-test'], {
    input: 'wk-test-password\n',
    env: { ARIA_DATA_DIR: dir },
  })
const server = spawn(process.execPath, ['apps/server/dist/main.js'], {
  env: {
    PATH: process.env.PATH,
    ARIA_PORT: port,
    ARIA_MODEL_MODE: 'demo',
    ARIA_DATA_DIR: dir,
    ARIA_ALLOWED_MODEL_ORIGINS: 'https://model.example.invalid',
  },
  stdio: ['ignore', 'pipe', 'inherit'],
})
try {
  let passed = false
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.startsWith('ARIA_READY ')) {
      // Keep the server deletion check independent from the client's encrypted draft store.
      const origin = 'http://localhost:' + port
      const { csrf } = await (await fetch(origin + '/api/session')).json()
      const saved = await fetch(origin + '/api/models', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({
          kind: 'save',
          revision: 0,
          confirm: true,
          profile: {
            name: '临时模型',
            model: 'wk-test',
            format: 'openai',
            baseUrl: 'https://model.example.invalid/v1',
            apiKey: 'wk-test-only',
            proxy: '',
            contextWindow: 8192,
            maxOutputTokens: 512,
          },
        }),
      })
      if (!saved.ok) throw Error('无法创建临时模型 ' + saved.status)
      const approvalOnly = process.env.ARIA_TEST_MODEL_APPROVAL !== undefined
      if (process.env.ARIA_TEST_STANDALONE && !approvalOnly && !process.env.ARIA_TEST_MODEL_FORMAT) {
        // The mock local client sees only files selected in this temporary runtime.
        await promisify(execFile)('cargo', ['test', '--locked', 'assistant::tests::standalone', '--', '--ignored'], {
          cwd,
          env: process.env,
          timeout: 150000,
        })
        const devices = await (await fetch(origin + '/api/devices')).json()
        if (devices.device || devices.roots?.length) throw Error('本机目录或设备注册到了 Web')
        console.log('通过本机模型通道完成多目录检索、自动选读与重启回放。')
      }
      const run = promisify(execFile)(binary, [], {
        cwd,
        env: {
          ...process.env,
          ARIA_TEST_PORT: port,
          ARIA_TEST_MODEL_HOST: modelHost,
          ARIA_TEST_MODEL_PORT: String(gateway.address().port),
        },
        timeout: Number(process.env.ARIA_TEST_WK_TIMEOUT_MS) || 90000,
      })
      run.child.stderr.pipe(process.stderr)
      const { stdout } = await run
      const panel = await (await fetch(origin + '/api/models')).json()
      if (process.env.ARIA_TEST_STANDALONE) {
        const list = await (await fetch(origin + '/api/conversations')).json()
        if (list.length !== 0 || panel.revision !== 1) throw Error('本机对话修改了 Web 数据')
        if (!approvalOnly && !process.env.ARIA_TEST_MODEL_FORMAT && !sawInstalledSkill)
          throw Error('本机模型没有收到已启用插件的技能说明')
      }
      const managementOnly = process.env.ARIA_TEST_MANAGEMENT_ONLY !== undefined
      const approvedCalls = process.env.ARIA_TEST_STANDALONE ? 2 : 1
      if (
        process.env.ARIA_TEST_STANDALONE &&
        !approvalOnly &&
        !managementOnly &&
        personalInputs.some((input, index) => input.private || input.pinned !== index > 0)
      )
        throw Error('个人记忆与本次选择不一致 ' + JSON.stringify(personalInputs))
      if (process.env.ARIA_TEST_STANDALONE && !approvalOnly && !managementOnly && efforts.join(',') !== 'low,high,high')
        throw Error('连接测试与本轮推理强度不符 ' + efforts.join(','))
      if (
        !approvalOnly &&
        !managementOnly &&
        (listCalls !== 1 ||
          chosenModels[0] === 'aria-test-model' ||
          chosenModels.slice(1).some((model) => model !== 'aria-test-model'))
      )
        throw Error('获取模型列表后，连接测试或会话使用的模型不正确')
      if (
        directCalls !== (managementOnly ? 0 : approvalOnly ? approvedCalls : 3) ||
        panel.revision !==
          (managementOnly || approvalOnly || process.env.ARIA_TEST_STANDALONE || process.env.ARIA_TEST_MODEL_ONLY
            ? 1
            : 2)
      )
        throw Error(`模型直连次数或服务端配置版本不符合预期（请求 ${directCalls} 次，版本 ${panel.revision}）`)
      passed = stdout.includes('ARIA_CHAT_OK')
      if (passed && approvalOnly) console.log(`拒绝时未发送请求，允许后网关收到 ${approvedCalls} 次经认证的 POST。`)
      else if (passed && !managementOnly)
        console.log('Mac 已使用同一密钥获取列表，测试默认模型，再用所选模型完成两次对话请求。')
      break
    }
  }
  if (!passed) throw Error('未完成原生验收，请检查临时服务和测试窗口')
} finally {
  gateway.closeAllConnections()
  gateway.close()
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit')
    server.kill('SIGTERM')
    await exited
  }
  await rm(dir, { recursive: true, force: true })
}
