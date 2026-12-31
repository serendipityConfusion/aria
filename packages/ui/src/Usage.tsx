import { UsageLedger } from './UsageLedger'
import { useEffect, useState } from 'react'
import type { UsageCounts } from '@aria/contracts'
import { api, message } from './api'
import type { Personal } from './plugins/memory'

export function UsagePage({ personal }: { personal: Personal }) {
  const [counts, setCounts] = useState<UsageCounts>()
  const [failure, setFailure] = useState('')
  useEffect(() => {
    void api<UsageCounts>('usage')
      .then(setCounts)
      .catch((e) => setFailure(message(e)))
  }, [])
  if (failure) return <p role="alert">{failure}</p>
  if (!counts) return <p>正在读取本机统计…</p>
  const rows = [
    [
      '自动记忆',
      !personal.enabled ? '插件已停用' : !personal.loaded ? '未知' : personal.policy.enabled ? '已开启' : '已关闭',
    ],
    ['文件调用', counts.files],
    ['日历调用', counts.calendar],
    ['Codex 回合', counts.turns],
    ['使用工作流模板', counts.template],
  ] as const
  return (
    <section className="usage-page">
      <p>仅统计这台 Mac 上当前助手的使用情况。计数不上传，不收集草稿或记忆内容。</p>
      <dl>
        {rows.map(([title, value]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p>文件和日历使用已有本机审计，按实际派发的调用去重。其余次数从本版本开始累计。</p>
      <UsageLedger />
    </section>
  )
}
