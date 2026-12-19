// Only in-memory inline images. A renderer cannot make the host read a path or fetch a URL.
export function imageInputs(value: unknown) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 4) throw Error('CODEX_IMAGES')
  let total = 0
  return value.map((url: unknown) => {
    if (typeof url !== 'string' || url.length > 14_000_000) throw Error('CODEX_IMAGES')
    const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(url)
    if (!match) throw Error('CODEX_IMAGES')
    const image = Buffer.from(match[2]!, 'base64')
    total += image.length
    if (total > 10 * 1024 * 1024 || image.length < 12 || image.toString('base64') !== match[2])
      throw Error('CODEX_IMAGES')
    const ok =
      match[1] === 'png'
        ? image.readBigUInt64BE() === 0x89504e470d0a1a0an
        : match[1] === 'jpeg'
          ? image.readUIntBE(0, 3) === 0xffd8ff
          : image.toString('latin1', 0, 4) === 'RIFF' && image.toString('latin1', 8, 12) === 'WEBP'
    if (!ok) throw Error('CODEX_IMAGES')
    return { type: 'image' as const, url }
  })
}
