import type { Migration } from '../../../platform/migrate.js'

// Conversations 独占以下三张表。消息保存原文，事件只保存可展示的脱敏数据。
export const conversationsMigrations: readonly Migration[] = [
  {
    id: 'conversations/001_init',
    statements: [
      `CREATE TABLE conversations (
        conversation_id text PRIMARY KEY,
        user_id text NOT NULL,
        assistant_id text NOT NULL,
        history_revision integer NOT NULL DEFAULT 1,
        last_message_seq integer NOT NULL DEFAULT 0,
        last_event_seq integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL
      )`,
      `CREATE TABLE conversation_messages (
        conversation_id text NOT NULL REFERENCES conversations (conversation_id) ON DELETE CASCADE,
        seq integer NOT NULL CHECK (seq > 0),
        client_message_id text NOT NULL,
        role text NOT NULL CHECK (role IN ('user', 'assistant')),
        content text NOT NULL,
        content_hash text NOT NULL,
        created_at timestamptz NOT NULL,
        PRIMARY KEY (conversation_id, seq),
        UNIQUE (conversation_id, client_message_id)
      )`,
      `CREATE TABLE conversation_events (
        conversation_id text NOT NULL REFERENCES conversations (conversation_id) ON DELETE CASCADE,
        seq integer NOT NULL CHECK (seq > 0),
        type text NOT NULL,
        task_id text,
        step_id text,
        data jsonb NOT NULL,
        created_at timestamptz NOT NULL,
        PRIMARY KEY (conversation_id, seq)
      )`,
    ],
  },
  {
    id: 'conversations/002_history',
    statements: [
      'ALTER TABLE conversations ADD COLUMN archived boolean NOT NULL DEFAULT false, ADD COLUMN custom_title text',
    ],
  },
]
