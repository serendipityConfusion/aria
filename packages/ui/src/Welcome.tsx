import type { ReactNode } from 'react'
import sunrise from './sunrise.svg'

export function Welcome({ project, tasks, children }: { tasks?: boolean; project?: boolean; children?: ReactNode }) {
  return (
    <div className="welcome">
      <img src={sunrise} alt="" width="440" height="132" />
      <h1>{project ? '想在这个项目里做什么？' : tasks ? '今天想完成什么？' : '今天想聊点什么？'}</h1>
      {children}
    </div>
  )
}
