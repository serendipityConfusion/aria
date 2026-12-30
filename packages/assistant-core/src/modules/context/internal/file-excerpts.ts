import { fitFileExcerpts } from '../../../platform/file-excerpts.js'
import type { PrepareContext } from '../contract/index.js'
import { assemble, countInput, type Material } from './assemble.js'
import type { TokenCounter } from './tokens.js'

export function fitSelectedFiles(input: PrepareContext, state: Material, budget: number, counter: TokenCounter) {
  const sources = input.results.map((result) => {
    if (!result.selected && !result.fileExcerpt) return null
    const { text } = JSON.parse(result.content) as { text: string }
    return {
      text,
      ...result.selected,
      ...(result.fileExcerpt && typeof result.params.line === 'number' && { line: result.params.line }),
    }
  })
  return fitFileExcerpts(sources, (excerpts) => {
    const results = input.results.map((result, i) => {
      const text = excerpts[i]
      return text === undefined ? result : { ...result, content: JSON.stringify({ text, excerpt: true }) }
    })
    const messages = assemble({ ...input, results }, state)
    const tokens = countInput(counter, messages, input.tools)
    return tokens <= budget ? { messages, tokens } : undefined
  })
}
