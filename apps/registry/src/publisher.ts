import { download } from '@aria/assistant-core/distribution/client'
// Validate before contacting the registry. Only an explicitly named artifact is read.
import { readFile, lstat } from 'node:fs/promises'
import { validateArtifact, maxBytes, verifyCatalog } from '@aria/assistant-core/distribution/format'
import { stableStringify } from '@aria/assistant-core/platform/hash'

export async function publish(kind: string | undefined, file: string | undefined, ...rest: string[]) {
  if (!file || !kind || !['plugin', 'model-template', 'auto'].includes(kind) || rest.length)
    throw Error('请指定 plugin 或 model-template 和一个 JSON 文件。')
  const info = await lstat(file)
  if (!info.isFile() || info.size > maxBytes) throw Error('请选择不超过 1 MiB 的普通 JSON 文件')
  const raw = await readFile(file)
  if (raw.length > maxBytes) throw Error('文件超过 1 MiB')
  const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  if (kind === 'auto') kind = payload?.format === 'aria-desktop-v1' ? 'desktop' : 'plugin'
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
  const key = process.env.ARIA_REGISTRY_PUBLIC_KEY
  if (kind === 'desktop' && !key) throw Error('请设置 ARIA_REGISTRY_PUBLIC_KEY')
  const catalog = async (publicKey: string) => verifyCatalog(await download(origin.origin, 'catalog'), publicKey)
  const before = key ? await catalog(key) : undefined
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
  if (key && before) {
    try {
      const after = await catalog(key)
      if (
        after.revision < before.revision ||
        !after.releases.some(
          (r) =>
            r.kind === kind &&
            r.id === meta.id &&
            r.version === meta.version &&
            r.digest === meta.digest &&
            (kind !== 'desktop' ||
              ('publisher' in meta &&
                stableStringify(r.publisher) === stableStringify(meta.publisher) &&
                stableStringify(r.permissions) === stableStringify(meta.permissions))) &&
            !r.withdrawn,
        )
      )
        throw Error('INVALID_PACKAGE')
    } catch {
      throw Error('仓库已接收，但未能确认签名目录，请核对后再操作。')
    }
  }
  console.log('已发布', origin.origin, kind, meta.id, meta.version, meta.digest)
}
