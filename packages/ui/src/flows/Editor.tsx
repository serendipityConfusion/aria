import { useEffect, useState } from 'react'
import { parameters, template, type Stage, type Target, type Template } from '@aria/contracts/workflows'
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
  skills,
  act,
  note,
  project,
}: {
  initial: Template
  skills: { id: string; name: string; version: string }[]
  act: (v: unknown) => void
  note: string
  project: string
}) {
  const [t, set] = useState(initial)
  const [models, options] = useState<Target[]>([])
  const [targets, choose] = useState<Record<number, Target>>({})
  const [values, fill] = useState<Record<string, string>>({})
  const [limits, budget] = useState<Limits>({ minutes: 0, tokens: 0, cost: 0 })
  const [error, fail] = useState('')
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
  function change(i: number, patch: Partial<Stage>) {
    set({ ...t, stages: t.stages.map((s, n) => (n === i ? { ...s, ...patch } : s)) })
  }
  const missing = t.stages.findIndex(
    (s, i) => !targets[i] || (s.role === 'skill' && !skills.some((x) => x.id === s.skill)),
  )
  const empty = parameters(t).find((k) => !Object.hasOwn(values, k) || !values[k]?.trim())
  const issue =
    missing >= 0
      ? '请为阶段 ' + (missing + 1) + ' 选择模型和所需技能。'
      : empty
        ? '请填写参数「' + empty + '」。'
        : limits.cost && t.stages.some((_, i) => !targets[i]?.rate)
          ? '请填写所有阶段的单价。'
          : ''
  function submit(action: string) {
    try {
      const checked = template(t)
      fail('')
      if (action === 'save') act({ action, template: checked })
      else
        act({
          action,
          template: checked,
          targets: t.stages.map((_, i) => targets[i]),
          values,
          ...limits,
          ...(note && { note, project }),
        })
    } catch {
      fail('请检查名称、阶段内容、技能和参数格式。参数名仅支持文字、数字与下划线。')
    }
  }
  return (
    <section>
      <label>
        模板名称
        <input value={t.name} maxLength={80} onChange={(e) => set({ ...t, name: e.target.value })} />
      </label>
      <small>
        用「{'{{目标}}'}」标记参数。阶段按顺序执行，只传递勾选的前序结果。技能阶段将新建独立对话，按原权限请求确认。
      </small>
      {t.stages.map((s, i) => (
        <article key={i}>
          <div className="flow-row">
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
            <label>
              <input
                type="checkbox"
                checked={i === 0 || s.confirm}
                disabled={i === 0 || s.role === 'skill'}
                onChange={(e) => change(i, { confirm: e.target.checked })}
              />
              执行前确认
            </label>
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
            maxLength={4000}
            value={s.prompt}
            onChange={(e) => change(i, { prompt: e.target.value })}
          />
          {!!i && (
            <div className="flow-row">
              引用
              {t.stages.slice(0, i).map((_, n) => (
                <label key={n}>
                  <input
                    type="checkbox"
                    checked={s.needs.includes(n)}
                    onChange={(e) =>
                      change(i, { needs: e.target.checked ? [...s.needs, n] : s.needs.filter((k) => k !== n) })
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
              value={targets[i]?.binding ?? ''}
              onChange={(e) => {
                const next = { ...targets }
                delete next[i]
                const m = models.find((x) => x.binding === e.target.value)
                if (m) next[i] = m
                choose(next)
              }}
            >
              <option value="">选择本机直连模型</option>
              {models.map((m) => (
                <option key={m.binding} value={m.binding}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          {targets[i] && (
            <label>
              每百万 Token 综合单价
              <input
                type="number"
                min={0}
                value={targets[i].rate}
                onChange={(e) => choose({ ...targets, [i]: { ...targets[i]!, rate: Number(e.target.value) } })}
              />
            </label>
          )}
        </article>
      ))}
      <div className="flow-row">
        <button
          disabled={t.stages.length >= 12}
          onClick={() => set({ ...t, stages: [...t.stages, stage('', 'execute', [t.stages.length - 1])] })}
        >
          添加阶段
        </button>
        <button
          disabled={t.stages.length === 1}
          onClick={() => {
            const next = { ...targets }
            delete next[t.stages.length - 1]
            choose(next)
            set({ ...t, stages: t.stages.slice(0, -1) })
          }}
        >
          移除末阶段
        </button>
        <button onClick={() => submit('save')}>另存模板</button>
      </div>
      {parameters(t).map((k) => (
        <label key={k}>
          参数 · {k}
          <input
            value={Object.hasOwn(values, k) ? values[k] : ''}
            onChange={(e) => fill({ ...values, [k]: e.target.value })}
          />
        </label>
      ))}
      <Budgets value={limits} set={budget} />
      {!models.length && <p>请先在模型设置中添加本机直连模型。</p>}
      {!!models.length && issue && <p>{issue}</p>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={!!issue} onClick={() => submit('start')}>
        创建任务并预览
      </button>
    </section>
  )
}
