import { AsyncLocalStorage } from 'node:async_hooks'

// 平台层数据库抽象。模块只通过 Database 取得当前连接，契约里不传事务对象。
// 事务类别见模块契约 §4：参与事务、独立提交、禁止在事务内、只读。

export type Row = Record<string, unknown>
export type QueryResult<T extends Row> = { rows: T[]; affectedRows: number }

export interface Sql {
  query<T extends Row = Row>(text: string, params?: readonly unknown[]): Promise<QueryResult<T>>
}

export interface Driver {
  readonly base: Sql
  begin<T>(work: (sql: Sql) => Promise<T>): Promise<T>
  exec(script: string): Promise<void>
  close(): Promise<void>
}

export class TransactionError extends Error {
  readonly code: 'TX_REQUIRED' | 'TX_FORBIDDEN'
  constructor(code: 'TX_REQUIRED' | 'TX_FORBIDDEN', operation: string) {
    super(`${code}: ${operation}`)
    this.code = code
  }
}

export class Database {
  private readonly store = new AsyncLocalStorage<Sql>()
  private readonly driver: Driver

  constructor(driver: Driver) {
    this.driver = driver
  }

  get inTransaction(): boolean {
    return this.store.getStore() !== undefined
  }

  /** 当前调用链上的事务连接；不在事务内时返回基础连接，只用于只读或独立操作。 */
  sql(): Sql {
    return this.store.getStore() ?? this.driver.base
  }

  /** 开启短事务。已在事务内时加入外层事务，由最外层决定提交或回滚。 */
  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.inTransaction) return work()
    return this.driver.begin(sql => this.store.run(sql, work))
  }

  /** “参与事务”类方法的入口检查。 */
  requireTransaction(operation: string): Sql {
    const sql = this.store.getStore()
    if (!sql) throw new TransactionError('TX_REQUIRED', operation)
    return sql
  }

  /** “禁止在事务内”类方法的入口检查，例如模型请求和工具派发。 */
  forbidTransaction(operation: string): void {
    if (this.inTransaction) throw new TransactionError('TX_FORBIDDEN', operation)
  }

  exec(script: string): Promise<void> {
    return this.driver.exec(script)
  }

  close(): Promise<void> {
    return this.driver.close()
  }
}
