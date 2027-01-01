import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { insertRows, reorder, rowsFor, stagesFor, type Row } from './stage-draft'
import {
  firstEditable,
  matchesDraft,
  maxStages,
  parameters,
  template,
  type Flow,
  type Stage,
  type Target,
  type Template,
} from '@aria/contracts/workflows'
import { listDrafts, modelBindings } from '../model-drafts'
import { localProblem } from '../local-model'
import { roles } from './runner'

const stage = (prompt: string, role: Stage['role'], needs: number[]): Stage => ({
  prompt,
  role,
  needs,
  skill: '',
  confirm: true,
})
export const blank: Template = { version: 1, name: '', stages: [stage('', 'execute', [])] }
export const sample: Template = {
  version: 1,
  name: '方案与独立评审',
  stages: [
    stage('为以下目标拟定计划：{{目标}}', 'plan', []),
    stage('按照计划生成草案，目标为 {{目标}}', 'execute', [0]),
    stage('检查草案是否满足 {{目标}}，列出修改建议。', 'review', [1]),
  ],
}
export type Limits = { minutes: number; tokens: number; cost: number }
export function Budgets({ value, set }: { value: Limits; set: (v: Limits) => void }) {
  return (
    <>
      <div className="flow-row">
        {(['minutes', 'tokens', 'cost'] as const).map((k) => (
          <label key={k}>
            {{ minutes: '分钟上限', tokens: 'Token 上限', cost: '费用上限' }[k]}
            <input
              type="number"
              min="0"
              value={value[k]}
              onChange={(e) =>
                set({ minutes: value.minutes, tokens: value.tokens, cost: value.cost, [k]: Number(e.target.value) })
              }
            />
          </label>
        ))}
      </div>
      <small>
        0 表示不限。每阶段前按创建以来的时间和已回报用量检查，可能超出。设费用上限需逐阶段填写单价，缺少用量时暂停。
      </small>
    </>
  )
}
export function Editor({
  initial,
  run,
  skills,
  act,
  note,
  project,
}: {
  initial: Template
  run: Flow | undefined
  skills: { id: string; name: string; version: string }[]
  act: (v: unknown) => void
  note: string
  project: string
}) {
  const [name, rename] = useState(initial.name)
  const fixed = run ? firstEditable(run) : 0
  const [rows, setRows] = useState(() => {
    const initialRows = rowsFor(initial, run)
    return fixed === initialRows.length && fixed < maxStages ? insertRows(initialRows, fixed, 1, fixed) : initialRows
  })
  const min = Math.max(1, fixed)
  const serial = useRef(rows.length)
  const root = useRef<HTMLElement>(null)
  const focus = useRef<number | undefined>(undefined)
  const [pending, confirm] = useState<{ message: string; apply: () => void }>()
  const dialog = useRef<HTMLDialogElement>(null)
  const [models, options] = useState<Target[]>([])
  const [values, fill] = useState<Record<string, string>>(run?.values ?? {})
  const [limits, budget] = useState<Limits>({ minutes: 0, tokens: 0, cost: 0 })
  const [error, fail] = useState('')
  const t: Template = { version: 1, name, stages: stagesFor(rows) }
  const params = parameters({ ...t, stages: t.stages.slice(fixed) })
  useLayoutEffect(() => {
    if (pending) dialog.current?.showModal()
  }, [pending])
  useLayoutEffect(() => {
    if (focus.current === undefined) return
    const row = root.current?.querySelector<HTMLElement>('[data-stage="' + focus.current + '"]')
    focus.current = undefined
    row?.scrollIntoView({ block: 'nearest' })
    row?.querySelector('textarea')?.focus({ preventScroll: true })
  }, [rows])
  useEffect(() => {
    void listDrafts().then(
      (ds) =>
        options(
          ds
            .filter((d) => !localProblem(d.profile))
            .flatMap((d) =>
              modelBindings(d).map((m) => ({
                binding: 'local:' + m.binding,
                version: d.version,
                label: d.profile.name + ' · ' + m.model + ' · ' + d.profile.baseUrl,
                rate: 0,
              })),
            ),
        ),
      () => fail('读取模型失败'),
    )
  }, [])
  function patch(i: number, update: Partial<Row>) {
    setRows(rows.map((r, n) => (i === n ? { ...r, ...update } : r)))
  }
  function change(i: number, update: Partial<Stage>) {
    patch(i, { stage: { ...rows[i]!.stage, ...update } })
  }
  function insert(at: number, count = 1) {
    const next = insertRows(rows, at, count, serial.current)
    serial.current += count
    focus.current = next[at]!.id
    setRows(next)
  }
  function arrange(next: Row[], index: number, message: string) {
    const { updated, affected } = reorder(rows, next)
    const apply = () => {
      focus.current = updated[Math.min(index, updated.length - 1)]?.id
      setRows(updated)
      confirm(undefined)
    }
    const removing = next.length < rows.length
    if (!removing && !affected.length) return apply()
    confirm({
      apply,
      message: message + (affected.length ? ' 将清除' + affected.join('、') + '（按调整前的编号）。' : ''),
    })
  }
  function move(i: number, to: number) {
    const next = rows.slice()
    next.splice(to, 0, ...next.splice(i, 1))
    arrange(next, to, '将阶段 ' + (i + 1) + ' 移到第 ' + (to + 1) + ' 位？')
  }
  const active = rows.slice(fixed)
  const modelReady = (target: Target | undefined) =>
    target && models.some((m) => m.binding === target.binding && m.version === target.version)
  const missing = active.findIndex(
    ({ stage: s, target }) => !modelReady(target) || (s.role === 'skill' && !skills.some((x) => x.id === s.skill)),
  )
  const empty = params.find((k) => !Object.hasOwn(values, k) || !values[k]?.trim())
  const incomplete = t.stages.findIndex((s) => !s.prompt.trim() || (s.role === 'skill' && !s.skill))
  const invalid = !name.trim()
    ? '请填写模板名称。'
    : incomplete >= 0
      ? '请填写阶段 ' + (incomplete + 1) + ' 的指令和所需技能。'
      : ''
  const issue =
    invalid ||
    (missing >= 0
      ? '请为阶段 ' + (missing + fixed + 1) + ' 选择可用的模型和所需技能。'
      : empty
        ? '请填写参数「' + empty + '」。'
        : (run?.cost ?? limits.cost) && active.some(({ target }) => !target?.rate)
          ? '请填写所有阶段的单价。'
          : '')
  const carryDraft = !!run?.revisions?.some((r) => r.index === fixed && r.reused)
  const keepDraft =
    carryDraft && rows[fixed]?.id === fixed && matchesDraft(run!, fixed, t.stages[fixed], rows[fixed].target, values)
  function submit(action: 'save' | 'start' | 'edit') {
    try {
      const checked = template(t)
      fail('')
      if (action === 'save') return act({ action, template: checked })
      const targets = active.map((r) => r.target)
      if (run) {
        act({
          action,
          id: run.id,
          planVersion: run.planVersion,
          from: fixed,
          stages: checked.stages.slice(fixed),
          targets,
          values,
          keepDraft,
        })
      } else {
        act({ action, template: checked, targets, values, ...limits, ...(note && { note, project }) })
      }
    } catch {
      fail('请检查名称、阶段内容、技能和参数格式。参数名仅支持文字、数字与下划线。')
    }
  }
  return (
    <section className="stage-editor" ref={root}>
      {run ? (
        <>
          <strong>{name}</strong>
          <p>
            已执行或正在处理的阶段已锁定。
            {run.status === 'stopped'
              ? '原任务保持终止。回放终止阶段并选择继续执行后续阶段，才能在新任务中使用修改。'
              : '保存后，下一次发送前会再次确认。已暂停的调度需手动恢复。'}
          </p>
        </>
      ) : (
        <label>
          模板名称
          <input
            placeholder="例如，整理调研结论"
            value={name}
            maxLength={80}
            onChange={(e) => rename(e.target.value)}
          />
        </label>
      )}
      <div className="flow-row stage-count">
        <label>
          阶段数量
          <select
            aria-label="阶段数量"
            value={rows.length}
            onChange={(e) => {
              const size = Number(e.target.value)
              if (size > rows.length) insert(rows.length, size - rows.length)
              else if (size < rows.length)
                arrange(
                  rows.slice(0, size),
                  size - 1,
                  '减少到 ' + size + ' 个阶段？将删除末尾 ' + (rows.length - size) + ' 个阶段及其配置。',
                )
            }}
          >
            {Array.from({ length: maxStages - min + 1 }, (_, k) => (
              <option key={k} value={min + k}>
                {min + k}
              </option>
            ))}
          </select>
        </label>
        <button disabled={rows.length >= maxStages} onClick={() => insert(fixed)}>
          <Plus />
          {fixed ? '在锁定阶段后插入' : '在开头插入'}
        </button>
      </div>
      <small>
        用「{'{{目标}}'}
        」标记参数。新增阶段默认引用上一步。只传递勾选的前序结果。验收要求会随指令发送给模型，需要人把关时请勾选「结果需人工验收」。
      </small>
      {rows.map(({ id, stage: s, target }, i) =>
        i < fixed && run ? (
          <details key={id} className="stage-locked">
            <summary>
              阶段 {i + 1} · {roles[s.role]} · {i < run.results.length ? '已完成' : '已开始'} · 已锁定
            </summary>
            <small>{target?.label}</small>
            <pre>{run.prompts[i]}</pre>
            {run.criteria?.[i] && <p>验收要求：{run.criteria[i]}</p>}
          </details>
        ) : (
          <article key={id} data-stage={id} aria-label={'阶段 ' + (i + 1)}>
            <div className="flow-row stage-heading">
              <strong>阶段 {i + 1}</strong>
              <select
                aria-label={'阶段 ' + (i + 1) + ' 角色'}
                value={s.role}
                onChange={(e) => change(i, { role: e.target.value as Stage['role'], skill: '', confirm: true })}
              >
                {Object.entries(roles).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
              <div className="stage-actions">
                <button
                  title="上移"
                  aria-label={'上移阶段 ' + (i + 1)}
                  disabled={i === fixed}
                  onClick={() => move(i, i - 1)}
                >
                  <ArrowUp />
                </button>
                <button
                  title="下移"
                  aria-label={'下移阶段 ' + (i + 1)}
                  disabled={i === rows.length - 1}
                  onClick={() => move(i, i + 1)}
                >
                  <ArrowDown />
                </button>
                <button
                  title="在此后插入阶段"
                  aria-label={'在阶段 ' + (i + 1) + ' 后插入'}
                  disabled={rows.length >= maxStages}
                  onClick={() => insert(i + 1)}
                >
                  <Plus />
                </button>
                <button
                  title="删除阶段"
                  aria-label={'删除阶段 ' + (i + 1)}
                  disabled={rows.length <= min}
                  onClick={() =>
                    arrange(
                      rows.filter((r) => r.id !== id),
                      i,
                      '删除阶段 ' + (i + 1) + ' 及其配置？',
                    )
                  }
                >
                  <Trash2 />
                </button>
              </div>
            </div>
            {s.role === 'skill' && (
              <label>
                技能
                <select value={s.skill} onChange={(e) => change(i, { skill: e.target.value })}>
                  <option value="">请选择已启用的技能</option>
                  {skills.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name} · {x.id} · {x.version}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <textarea
              aria-label={'阶段 ' + (i + 1) + ' 指令'}
              placeholder="描述本阶段的任务和预期交付物"
              maxLength={4000}
              value={s.prompt}
              onChange={(e) => change(i, { prompt: e.target.value })}
            />
            <label className="stage-criteria">
              验收要求（可选）
              <textarea
                aria-label={'阶段 ' + (i + 1) + ' 验收要求'}
                placeholder={
                  {
                    plan: '范围、依赖和风险是否明确？每个步骤要交付什么？',
                    execute: '交付物是否完整？哪些结论有证据，哪些尚未核实？',
                    review: '是否逐项核对目标，标出遗漏和需要人决定的问题？',
                    skill: '回执能否证明操作成功？影响的对象和范围是否正确？',
                  }[s.role]
                }
                maxLength={2000}
                value={s.acceptance ?? ''}
                onChange={(e) => change(i, { acceptance: e.target.value })}
              />
            </label>
            <div className="stage-checks">
              <label>
                <input
                  type="checkbox"
                  checked={i === 0 || s.confirm}
                  disabled={i === 0 || s.role === 'skill'}
                  onChange={(e) => change(i, { confirm: e.target.checked })}
                />
                执行前确认
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={!!s.reviewRequired}
                  onChange={(e) => change(i, { reviewRequired: e.target.checked })}
                />
                结果需人工验收
              </label>
            </div>
            {s.reviewRequired && (
              <small>
                结果通过前暂停后续阶段。
                {s.role === 'skill'
                  ? '驳回将终止任务，已执行的操作不会撤销。'
                  : '可退回本阶段修改，重新发送会产生用量。'}
              </small>
            )}
            {!!i && (
              <div className="stage-checks stage-needs">
                引用
                {rows.slice(0, i).map((prev, n) => (
                  <label key={prev.id}>
                    <input
                      type="checkbox"
                      checked={s.needs.includes(prev.id)}
                      onChange={(e) =>
                        change(i, {
                          needs: e.target.checked ? [...s.needs, prev.id] : s.needs.filter((k) => k !== prev.id),
                        })
                      }
                    />
                    阶段 {n + 1}
                  </label>
                ))}
              </div>
            )}
            <label>
              接收模型
              <select
                value={modelReady(target) ? target!.binding : ''}
                onChange={(e) => patch(i, { target: models.find((x) => x.binding === e.target.value) })}
              >
                <option value="">
                  {target && !modelReady(target) ? '模型已变化，请重新选择' : '选择本机直连模型'}
                </option>
                {models.map((m) => (
                  <option key={m.binding} value={m.binding}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            {target && (
              <label>
                每百万 Token 综合单价
                <input
                  type="number"
                  min={0}
                  value={target.rate}
                  onChange={(e) => patch(i, { target: { ...target, rate: Number(e.target.value) } })}
                />
              </label>
            )}
          </article>
        ),
      )}
      <div className="flow-row stage-count">
        <button disabled={rows.length >= maxStages} onClick={() => insert(rows.length)}>
          <Plus />
          添加阶段
        </button>
        {!run && (
          <button disabled={!!invalid} onClick={() => submit('save')}>
            另存模板
          </button>
        )}
      </div>
      {params.map((k) => (
        <label key={k}>
          参数 · {k}
          <input
            value={Object.hasOwn(values, k) ? values[k] : ''}
            onChange={(e) => fill({ ...values, [k]: e.target.value })}
          />
        </label>
      ))}
      {!run && <Budgets value={limits} set={budget} />}
      {carryDraft && (
        <p>
          {keepDraft ? '重放阶段会保留原来的退回稿和修改意见。' : '调整重放阶段后，将不再附上原来的退回稿和修改意见。'}
        </p>
      )}
      {!models.length && !!active.length && <p>请先在模型设置中添加本机直连模型。</p>}
      {issue && <p>{issue}</p>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={!!issue} onClick={() => submit(run ? 'edit' : 'start')}>
        {run ? '保存阶段调整' : '创建任务并预览'}
      </button>
      {pending && (
        <dialog
          ref={dialog}
          className="stage-confirm"
          aria-label="确认调整阶段"
          onCancel={(e) => {
            e.preventDefault()
            confirm(undefined)
          }}
          onClose={(e) => e.stopPropagation()}
        >
          <p>{pending.message}</p>
          <div className="stage-checks">
            <button onClick={() => confirm(undefined)}>取消</button>
            <button className="primary" onClick={pending.apply}>
              确认调整
            </button>
          </div>
        </dialog>
      )}
    </section>
  )
}
