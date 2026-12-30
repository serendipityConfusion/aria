import { useMemo, useState } from 'react'
import { assistant, localCore, remote } from './api'

type Place = { rootId: string; path: string }
type Entry = Place & { starred: boolean; recent: boolean }
const same = (a: Place, b: Place) => a.rootId === b.rootId && a.path === b.path

function read(key: string): Entry[] {
  if (!key) return []
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (!Array.isArray(rows)) return []
    return rows
      .slice(0, 40)
      .filter(
        (x) =>
          x &&
          typeof x.rootId === 'string' &&
          typeof x.starred === 'boolean' &&
          typeof x.recent === 'boolean' &&
          typeof x.path === 'string' &&
          !/[\\\x00-\x1f]/u.test(x.path) &&
          (!x.path || x.path.split('/').every((part: string) => part && part !== '.' && part !== '..')),
      )
  } catch {
    return []
  }
}

export function useDirectoryShortcuts(device?: string) {
  const key = localCore && !remote && device ? 'aria.directories.' + JSON.stringify([assistant, device]) : ''
  const [revision, bump] = useState(0)
  const entries = useMemo(() => read(key), [key, revision])
  const [failure, setFailure] = useState('')
  function update(rows: Entry[]) {
    if (!key) return
    try {
      localStorage.setItem(
        key,
        JSON.stringify(rows.map(({ rootId, path, starred, recent }) => ({ rootId, path, starred, recent }))),
      )
      bump((n) => n + 1)
      setFailure('')
    } catch {
      setFailure('本机无法保存目录快捷方式。')
    }
  }
  const starred = (place: Place) => entries.some((e) => same(e, place) && e.starred)
  function toggle(place: Place, roots?: string[]) {
    const next = read(key).filter((e) => !roots || roots.includes(e.rootId))
    const found = next.find((e) => same(e, place))
    if (!found?.starred && next.filter((e) => e.starred).length >= 20) {
      setFailure('最多收藏 20 个目录，请先取消一个收藏。')
      return
    }
    if (found) found.starred = !found.starred
    else next.unshift({ ...place, starred: true, recent: false })
    update(next.filter((e) => e.starred || e.recent))
  }
  function remember(places: Place[]) {
    if (!key || !places.length) return
    const prev = read(key)
    const rows = [
      ...places.map(({ rootId, path }) => ({
        rootId,
        path,
        starred: prev.some((e) => same(e, { rootId, path }) && e.starred),
        recent: true,
      })),
      ...prev.filter((e) => !places.some((p) => same(e, p))),
    ]
    let count = 0
    for (const row of rows) if (row.recent && ++count > 8) row.recent = false
    update(rows.filter((e) => e.recent || e.starred))
  }
  return {
    active: !!key,
    entries,
    starred,
    toggle,
    remember,
    failure,
    clear: () =>
      update(
        read(key)
          .filter((e) => e.starred)
          .map((e) => ({ ...e, recent: false })),
      ),
  }
}
