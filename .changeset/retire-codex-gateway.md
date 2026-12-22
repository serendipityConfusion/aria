---
'@aria/assistant-core': patch
'@aria/contracts': patch
'@aria/desktop': patch
'@aria/registry': patch
'@aria/server': patch
'@aria/web': patch
---

移除 Aria 的 Codex 专用网关和旧版 Codex App Server 直连。保留自定义 API 地址、Chat Completions、Responses、Anthropic Messages 和两种原生 CLI 配置。

旧网关历史可查看并手动交接。旧版直连可通过「另建直连」重新配置，不复制密钥、不自动切换或重发。需要 Codex 原生工具时，请选用 CLI 配置。
