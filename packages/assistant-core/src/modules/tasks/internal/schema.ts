import type { Migration } from '../../../platform/migrate.js'

// Tasks 独占以下三张表，其他模块不能直接读写。
export const tasksMigrations: readonly Migration[] = [
  {
    id: 'tasks/001_init',
    statements: [
      `CREATE TABLE tasks (
        task_id text PRIMARY KEY,
        user_id text NOT NULL,
        assistant_id text NOT NULL,
        conversation_id text NOT NULL,
        status text NOT NULL CHECK (status IN ('running', 'waiting_input', 'completed', 'failed', 'cancelled')),
        revision integer NOT NULL CHECK (revision >= 1),
        goal text NOT NULL,
        origin_message_seq integer NOT NULL CHECK (origin_message_seq > 0),
        mode text NOT NULL CHECK (mode IN ('unselected', 'skill', 'general')),
        skill jsonb,
        pending_question jsonb,
        outcome jsonb,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CHECK ((mode = 'skill') = (skill IS NOT NULL)),
        CHECK ((status = 'waiting_input') = (pending_question IS NOT NULL))
      )`,
      // 每个会话最多一个未结束的任务。
      `CREATE UNIQUE INDEX tasks_one_active_per_conversation ON tasks (conversation_id)
        WHERE status NOT IN ('completed', 'failed', 'cancelled')`,
      // 只追加：每次修改记一行，当前值取最高修订号。
      `CREATE TABLE task_facts (
        task_id text NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
        revision integer NOT NULL,
        field text NOT NULL,
        value jsonb NOT NULL,
        source jsonb NOT NULL,
        original_text text,
        PRIMARY KEY (task_id, revision, field)
      )`,
      `CREATE TABLE task_actions (
        action_id text PRIMARY KEY,
        task_id text NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
        kind text NOT NULL,
        fingerprint text NOT NULL,
        result jsonb NOT NULL,
        created_at timestamptz NOT NULL
      )`,
    ],
  },
]
