import { CopyButton } from './CopyButton'
import { isValidElement, memo, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Mermaid } from './diagrams/Mermaid'

const components: Components = {
  // Never fetch resources referenced by a model or by untrusted file contents.
  img: ({ alt }) => <>{alt}</>,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} rel="noopener noreferrer" target="_blank">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  pre: ({ children }) => <CodeBlock complete={false}>{children}</CodeBlock>,
  table: ({ children }) => (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  ),
}

function CodeBlock({ children, complete }: { children: ReactNode; complete: boolean }) {
  if (
    !isValidElement<{ className?: string; children?: string }>(children) ||
    typeof children.props.children !== 'string'
  )
    return <pre>{children}</pre>
  const language = children.props.className?.match(/language-([^ ]+)/)?.[1]
  const source = children.props.children.replace(/\n$/, '')
  if (complete && language?.toLowerCase() === 'mermaid') return <Mermaid key={source} source={source} />
  return (
    <div className="code-block">
      <div>
        <span>{language || '代码'}</span>
        <CopyButton label="复制代码" text={source} />
      </div>
      <pre>{children}</pre>
    </div>
  )
}
const finished: Components = {
  ...components,
  pre: ({ children }) => <CodeBlock complete>{children}</CodeBlock>,
}

export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={streaming ? components : finished} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  )
})
