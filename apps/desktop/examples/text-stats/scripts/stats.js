function run({ stdin = '' }) {
  return { lines: stdin ? stdin.split(/\r\n?|\n/).length : 0, codePoints: Array.from(stdin).length }
}
