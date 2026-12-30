import type { LoadedSkill } from '../../plugins/contract/index.js'

// Rank only after policy, directory and per-turn restrictions have been applied.
function terms(text: string) {
  const words = text.toLowerCase().match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? []
  return new Set(
    words.flatMap((w) =>
      /^[a-z0-9]/.test(w) || w.length < 2 ? [w] : Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)),
    ),
  )
}
export function retrieveTools(skill: LoadedSkill, query: string, used: readonly string[]) {
  const optional = new Set(skill.optionalTools)
  const pinned = new Set(used)
  const candidates = skill.tools.filter((t) => optional.has(t.id) && !pinned.has(t.id))
  if (candidates.length <= 6) return skill
  const q = terms(query)
  const docs = candidates.map((t) => ({ id: t.id, name: terms(t.id), body: terms(t.description) }))
  const frequency = new Map<string, number>()
  for (const d of docs) for (const k of new Set([...d.name, ...d.body])) frequency.set(k, (frequency.get(k) ?? 0) + 1)
  const explicit = new Set(query.toLowerCase().match(/[a-z0-9_]+(?:\.[a-z0-9_]+)+/g))
  const ranked = docs
    .map((d) => {
      let score = explicit.has(d.id.toLowerCase()) ? 1000 : 0
      for (const k of new Set([...d.name, ...d.body]))
        if (q.has(k)) score += (d.name.has(k) ? 3 : 1) * Math.log(1 + docs.length / (frequency.get(k) ?? 1))
      return { id: d.id, score }
    })
    .sort((a, b) => b.score - a.score)
  for (const t of ranked.slice(0, 6)) pinned.add(t.id)
  return { ...skill, tools: skill.tools.filter((t) => !optional.has(t.id) || pinned.has(t.id)) }
}
