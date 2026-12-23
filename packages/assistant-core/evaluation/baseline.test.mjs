import { test } from 'node:test'
import assert from 'node:assert/strict'
import { paths, score } from './baseline.mjs'

const intent = { path: paths.openai, names: ['aria_intent'], tools: [], pairs: [] }
const decision = { ...intent, names: ['aria_ask', 'aria_finish'] }
const clock = { ...decision, names: [...decision.names, 'tool_1'], tools: ['clock.now'] }
const resume = {
  format: 'openai',
  id: 'resume',
  skill: { id: 'clock.city', version: '1.0.0' },
  sameTask: true,
  first: 'waiting_input',
  status: 'completed',
  waits: ['STEP_LIMIT'],
  requests: [intent, clock, { ...clock, pairs: [['call_2', 'call_2']] }],
  actions: ['intent', 'call', 'finish'],
  attempts: ['clock.now'],
  results: ['succeeded'],
}

test('resume must keep its task, match the original call and execute once', () => {
  assert.deepEqual(score(resume).failures, [])
  assert.deepEqual(
    score({ ...resume, sameTask: false, requests: [intent, clock, clock], attempts: ['clock.now', 'clock.now'] })
      .failures,
    ['continuity', 'attempts', 'pair'],
  )
})
test('a leaked wire tool fails even when the internal tool list is empty', () => {
  const disabled = {
    format: 'openai',
    id: 'disabled',
    sameTask: true,
    probe: { hits: [] },
    skill: null,
    first: 'completed',
    status: 'completed',
    waits: [],
    requests: [intent, decision],
    actions: ['intent', 'finish'],
    attempts: [],
    results: [],
  }
  assert.deepEqual(score(disabled).failures, [])
  assert.deepEqual(score({ ...disabled, requests: [intent, { ...decision, names: clock.names }] }).failures, ['wire'])
})
test('a blocked directory request must stop before the model and report the permission reason', () => {
  const denied = {
    id: 'directory',
    skill: { id: 'files.lookup', version: '1.0.0' },
    sameTask: true,
    first: 'waiting_input',
    status: 'waiting_input',
    waits: ['PERMISSION_DENIED'],
    requests: [],
    actions: [],
    attempts: [],
    results: [],
  }
  assert.deepEqual(score(denied).failures, [])
  assert.deepEqual(score({ ...denied, waits: ['ASK'] }).failures, ['waits'])
})
