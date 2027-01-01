import type { ReactNode } from 'react'
// Two mirrored banks of signal lines frame the application mark.
const traces = Array.from(
  { length: 15 },
  (_, i) => `M0 50 C52 50 72 ${8 + i * 5} 111 ${43 + i * 1.6} S158 ${85 - i * 5} 180 50`,
)

export function Welcome({ project, tasks, children }: { tasks?: boolean; project?: boolean; children?: ReactNode }) {
  return (
    <div className="welcome">
      <div className="signal" aria-hidden="true">
        <svg viewBox="0 0 440 100" fill="none" stroke="currentColor">
          {traces.map((d) => (
            <path key={d} d={d} />
          ))}
          <g transform="translate(440 100) rotate(180)">
            {traces.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <circle cx="220" cy="50" r="39" strokeDasharray="1 4" />
          <circle cx="220" cy="50" r="33" />
        </svg>
        <img src="./aria.svg" alt="" />
      </div>
      <h1>{project ? '想在这个项目里做什么？' : tasks ? '今天想完成什么？' : '今天想聊点什么？'}</h1>
      {children}
    </div>
  )
}
