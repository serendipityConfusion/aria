import { test, expect } from 'vitest'
import { hunks, selectedChange } from './hunks.js'
test('partial edits preserve CRLF and missing final newline and reject forged ids', () => {
  const edit = { name: 'source', before: 'a\r\nb\r\nc', after: 'x\r\nb\r\ny' }
  expect(hunks(edit)).toHaveLength(2)
  expect(selectedChange(edit, [0]).after).toBe('x\r\nb\r\nc')
  expect(selectedChange(edit, [1]).after).toBe('a\r\nb\r\ny')
  expect(selectedChange(edit, [1, 0])).toEqual(edit)
  for (const ids of [[], [0, 0], [-1], [2], ['1'], [1.5], null]) expect(() => selectedChange(edit, ids)).toThrow()
  expect(hunks({ ...edit, before: 'a\n'.repeat(999), after: 'b\n'.repeat(999) })).toEqual([])
})
