---
'@aria/assistant-core': patch
'@aria/contracts': patch
'@aria/desktop': patch
'@aria/web': patch
---

交接在输入区确认，在原对话中显示一行提示。标题、链接、文字草稿和历史记录保持不变。侧栏只显示一条对话，删除时会明确提示包含交接前的记录。

模型选择器显示本机 Codex 使用的提供方。Codex 最后一条提问失败且没有后续回复、工具操作或待核对结果时，可在原消息上编辑并重试，保留输入区草稿。
