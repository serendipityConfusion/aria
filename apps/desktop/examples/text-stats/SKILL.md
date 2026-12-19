---
name: text-stats
description: 统计用户给出的短文本中有多少行、多少个 Unicode 码点，或仅回显文本以核对输入。
---

只分析用户直接提供的文字。如果缺少文字，先请用户补充。不要自行读取文件。
把用户给出的原文原样放入工具参数 stdin，不要添加换行或引号。

- 默认选择 scripts/stats.js，返回行数和 Unicode 码点数。
- 用户明确指定 Python 时，选择 scripts/stats.py，返回相同统计。
- 用户要求 Shell 回显时，选择 scripts/echo.sh，仅回显原文。

一次只调用一个工具。若指定的工具不可用，说明限制。用户确认并收到回执后，再根据实际输出回答。
