const presets = [32768, 65536, 131072, 200000, 262144, 524288, 1000000, 2000000]

function compact(tokens: number) {
  if (tokens === 0) return '0'
  if (tokens % 1048576 === 0) return tokens / 1048576 + 'M'
  if (tokens % 1000000 === 0) return tokens / 1000000 + 'M'
  if (tokens % 1000 === 0) return tokens / 1000 + 'K'
  if (tokens % 1024 === 0) return tokens / 1024 + 'K'
  return tokens.toLocaleString('en-US')
}

function exact(tokens: number) {
  return tokens.toLocaleString('en-US') + ' tokens'
}

export function TokenCapacity({ tokens }: { tokens: number }) {
  return (
    <data value={tokens} title={exact(tokens)}>
      {compact(tokens)}
    </data>
  )
}

export function ContextPresets({ value, select }: { value: number; select: (tokens: number) => void }) {
  return (
    <div className="context-presets" role="group" aria-label="常用上下文窗口">
      {presets.map((tokens) => (
        <button
          key={tokens}
          type="button"
          title={exact(tokens)}
          aria-pressed={value === tokens}
          onClick={() => select(tokens)}
        >
          {compact(tokens)}
        </button>
      ))}
    </div>
  )
}
