import type { ReactNode } from 'react'
import sunrise from './sunrise.svg'

export function Welcome({ project, children }: { project?: boolean; children?: ReactNode }) {
  return (
    <div className="welcome">
      <img src={sunrise} alt="" width="440" height="132" />
      <h1>{project ? '想在这个项目里做什么？' : '今天想聊点什么？'}</h1>
      {children}
    </div>
  )
}
