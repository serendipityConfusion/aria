import { CopyButton } from './CopyButton'
import { isValidElement, memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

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
  pre: ({ children }) => {
    if (
      !isValidElement<{ className?: string; children?: string }>(children) ||
      typeof children.props.children !== 'string'
    )
      return <pre>{children}</pre>
    const language = children.props.className?.match(/language-([^ ]+)/)?.[1]
    return (
      <div className="code-block">
        <div>
          <span>{language || '代码'}</span>
          <CopyButton label="复制代码" text={children.props.children.replace(/\n$/, '')} />
        </div>
        <pre>{children}</pre>
      </div>
    )
  },
  table: ({ children }) => (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  ),
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  )
})
