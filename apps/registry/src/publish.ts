// Validate before contacting the registry. Only an explicitly named artifact is read.
import { readFile } from 'node:fs/promises'
import { validateArtifact, maxBytes } from '@aria/assistant-core/distribution/format'
import { stableStringify } from '@aria/assistant-core/platform/hash'

async function publish() {
  const [kind, file, ...rest] = process.argv.slice(2)
  if (!file || !kind || !['plugin', 'model-template'].includes(kind) || rest.length)
    throw Error('请指定 plugin 或 model-template 和一个 JSON 文件。')
  const raw = await readFile(file)
  if (raw.length > maxBytes) throw Error('文件超过 1 MiB')
  const payload = JSON.parse(raw.toString('utf8'))
  const { meta } = await validateArtifact(kind, payload)
  const origin = URL.parse(process.env.ARIA_REGISTRY_URL ?? 'http://127.0.0.1:3211')
  if (
    !origin ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    !(
      origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
    )
  )
    throw Error('仓库地址必须为 HTTPS 或本机回环 HTTP 来源')
  const token = process.env.ARIA_REGISTRY_WRITE_TOKEN
  if (!token) throw Error('请设置 ARIA_REGISTRY_WRITE_TOKEN')
  const response = await fetch(origin.origin + '/v1/packages/' + [kind, meta.id, meta.version].join('/'), {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: stableStringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw Error('发布失败 HTTP ' + response.status)
  const result = (await response.json()) as { digest: string }
  if (result.digest !== meta.digest) throw Error('响应摘要不匹配')
  console.log('已发布', origin.origin, kind, meta.id, meta.version, meta.digest)
}
publish().catch((e) => {
  console.error(
    e instanceof SyntaxError
      ? 'JSON 格式错误'
      : e instanceof Error && !(e instanceof TypeError)
        ? e.message
        : '请检查仓库可用性及发布文件。',
  )
  process.exitCode = 1
})
