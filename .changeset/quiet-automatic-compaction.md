---
'@aria/assistant-core': patch
'@aria/web': patch
'@aria/desktop': patch
'@aria/server': patch
---

直连对话没有可压缩的历史时，自动检查静默跳过，旧对话也不再重复显示这类提示。手动压缩仍显示结果，调用链路保留实际压缩和失败记录。
