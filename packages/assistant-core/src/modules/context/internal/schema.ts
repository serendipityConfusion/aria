import type { Migration } from '../../../platform/migrate.js'

// Context 独占摘要表。只追加：新摘要是新修订号，旧版本保留用于按清单复现模型输入。
export const contextMigrations: readonly Migration[] = [
  {
    id: 'context/001_init',
    statements: [
      `CREATE TABLE context_summaries (
        conversation_id text NOT NULL,
        revision integer NOT NULL CHECK (revision >= 1),
        user_id text NOT NULL,
        assistant_id text NOT NULL,
        through_message_seq integer NOT NULL CHECK (through_message_seq > 0),
        history_revision integer NOT NULL,
        policy_revision integer NOT NULL,
        profile_id text NOT NULL,
        summary jsonb NOT NULL,
        created_at timestamptz NOT NULL,
        invalidated_at timestamptz,
        invalid_reason text,
        PRIMARY KEY (conversation_id, revision)
      )`,
    ],
  },
]
