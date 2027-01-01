import type { Flow, Stage, Target, Template } from '@aria/contracts/workflows'

// While editing, dependencies use stable row IDs. Only the saved template
// uses positional indices. A model and its rate travel with the stage.
export type Row = { id: number; stage: Stage; target: Target | undefined }
export function rowsFor(initial: Template, run?: Flow): Row[] {
  return initial.stages.map((stage, id) => ({ id, stage, target: run?.targets[id] }))
}
export function insertRows(rows: Row[], index: number, count: number, nextId: number) {
  const next = rows.slice()
  for (let i = index; i < index + count; i++) {
    const stage: Stage = { role: 'execute', skill: '', prompt: '', confirm: true, needs: i ? [next[i - 1]!.id] : [] }
    next.splice(i, 0, { id: nextId++, stage, target: undefined })
  }
  return next
}

export function reorder(rows: Row[], next: Row[]) {
  const affected: string[] = []
  const before = new Set<number>()
  const number = (id: number) => rows.findIndex((r) => r.id === id) + 1
  const updated = next.map((row) => {
    const needs = row.stage.needs.filter((id) => before.has(id))
    const lost = row.stage.needs.filter((id) => !before.has(id))
    before.add(row.id)
    if (!lost.length) return row
    affected.push('阶段 ' + number(row.id) + ' 对阶段 ' + lost.map(number).join('、') + ' 的引用')
    return { ...row, stage: { ...row.stage, needs } }
  })
  return { updated, affected }
}

export function stagesFor(rows: Row[]): Stage[] {
  const order = rows.map((row) => row.id)
  return rows.map(({ stage }, i) => ({
    ...stage,
    confirm: !i || stage.role === 'skill' || stage.confirm,
    needs: stage.needs.map((id) => order.indexOf(id)),
  }))
}
