# Changesets

这个目录记录尚未发布的版本变更。每次面向用户的改动提交一个 `.changeset/<name>.md`：

```md
---
'@aria/desktop': patch
---

个人记忆支持按相关度检索和按草稿内容推荐引用。
```

合并前运行 `pnpm version:packages` 统一更新各包版本与 `CHANGELOG.md`。所有包均为私有包，不发布到 npm；桌面端、Web、服务端、资源中心和核心库共用同一份变更记录，版本号由这里统一维护。

详见 [changesets 文档](https://github.com/changesets/changesets)。
