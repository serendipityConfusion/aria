function run() {
  const text = files[args[0]]
  if (typeof text !== 'string') throw Error('请选择文件')
  const breaks = text.match(/\r\n|[\r\n]/g)?.length ?? 0
  return {
    lines: breaks + (text && !/[\r\n]$/.test(text) ? 1 : 0),
    codePoints: Array.from(text).length,
  }
}
