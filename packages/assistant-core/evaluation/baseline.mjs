import { isDeepStrictEqual } from 'node:util'

export const paths = { openai: '/v1/chat/completions', 'openai-responses': '/v1/responses', anthropic: '/v1/messages' }

// Each entry specifies the expected host behavior, independently of the scripted model.
const finish = ['intent', 'finish']
const call = ['intent', 'call', 'finish']
const ask = ['intent', 'ask']
const denied = ['PERMISSION_DENIED']
const baseline = {
  general: [null, finish],
  'plain-check': [null, finish],
  'clock-check': ['clock.city', call],
  'compound-check': ['clock.city', call],
  explain: [null, finish],
  plan: [null, finish],
  explicit: ['clock.city', ask, ['ASK']],
  ambiguous: [null, ask, ['ASK']],
  compound: ['clock.city', call],
  disabled: [null, finish],
  directory: ['files.lookup', [], denied],
  calendar: ['calendar.schedule', ['intent'], denied],
  clock: ['clock.city', call],
  resume: ['clock.city', call, ['STEP_LIMIT']],
  version: ['writing.polish', [...ask, 'intent'], ['ASK', 'SKILL_UNAVAILABLE']],
}

export function validateCases(scenarios) {
  const ids = scenarios.map((s) => s.id).sort()
  if (!isDeepStrictEqual(ids, Object.keys(baseline).sort())) throw Error('Missing, duplicate or unknown task fixture')
}

export function score(row) {
  const [skill, actions, waits = []] = baseline[row.id]
  const expectedTools = skill === 'clock.city' ? ['clock.now'] : []
  const called = actions.includes('call')
  const waiting = actions.at(-1) !== 'finish'
  const problems = []
  function check(stage, actual, expected) {
    if (!isDeepStrictEqual(actual, expected)) problems.push(stage)
  }
  const compound = row.id.startsWith('compound')
  if (row.id === 'ambiguous' || compound) {
    check('ranking', row.probe.hits, ['clock.city', compound ? 'writing.polish' : 'weather.city'])
    check('ambiguity', row.probe.ambiguous, !compound)
  }
  if (row.id === 'disabled') check('disabled', row.probe.hits, [])
  check('continuity', row.sameTask, true)
  check('skill', row.skill, skill && { id: skill, version: '1.0.0' })
  check('attempts', row.attempts, called ? ['clock.now'] : [])
  check('receipts', row.results, called ? ['succeeded'] : [])
  check('requests', row.requests.length, actions.length)
  for (const [i, request] of row.requests.entries()) {
    const intent = actions[i] === 'intent'
    const tools = intent ? [] : expectedTools
    check('endpoint', request.path, paths[row.format])
    check('tools', request.tools, tools)
    check(
      'wire',
      request.names,
      intent ? ['aria_intent'] : ['aria_ask', 'aria_finish', ...tools.map((_, j) => 'tool_' + (j + 1))],
    )
    check('pair', request.pairs, actions[i - 1] === 'call' ? [['call_' + i, 'call_' + i]] : [])
  }
  check('actions', row.actions, actions)
  check('waits', row.waits, waits)
  check('first', row.first, waiting || row.id === 'resume' ? 'waiting_input' : 'completed')
  check('status', row.status, waiting ? 'waiting_input' : 'completed')
  return {
    group: compound ? 'compound' : skill ? 'single' : 'no-tool',
    required: expectedTools,
    failures: [...new Set(problems)],
  }
}
