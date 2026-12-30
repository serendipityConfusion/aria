# 资源中心部署与发布

[文档首页](../README.md) · [能力矩阵](../capabilities.md) · [权限与数据](../architecture/permissions.md)

## 独立运行资源中心

在 Web 或 Mac 本机工作区打开「插件管理」。默认显示「已安装插件」，可查看内置插件、配置工具和管理已下载的技能。切换到「资源中心」后可连接可信来源、检查更新、下载技能和导入模型模板。未连接时不影响日常对话。进入远端账号工作区后仅管理远端插件，不显示本机资源。

资源中心是可选的独立服务，和账号登录分别配置。入口为 `?page=plugins&tab=resources`。

仓库用 Fastify 独立启动，默认只读。使用专用数据目录和独立的发布令牌，进程不读取 Web 的 `.env`。首次启动生成 Ed25519 签名密钥，管理员须妥善保管数据目录及其中的 `registry.pem`。单个数据目录只运行一个仓库进程。终端打印的公钥用于客户端验签。

```sh
# 如需发布，先在服务进程和发布终端的环境中设置相同的 ARIA_REGISTRY_WRITE_TOKEN
pnpm registry
# 在另一个终端从项目根目录发布示例，可用 ARIA_REGISTRY_URL 指定其他可信 HTTPS 仓库
pnpm registry:publish plugin apps/registry/examples/minutes.json
pnpm registry:publish model-template apps/registry/examples/model.json
```

默认地址 `http://127.0.0.1:3211`，数据目录 `.aria-registry`，分别用 `ARIA_REGISTRY_PORT` 和 `ARIA_REGISTRY_DATA_DIR` 覆盖。两个运行端分别在「插件管理 → 资源中心」输入地址与签名公钥，点击「验证并连接」。Web 还需在 `ARIA_REGISTRY_ORIGINS` 放行来源，默认只允许本机 3211。安装技能后按助手启用版本，切换到已有旧版可回退。断开资源中心后仍可在「已安装插件」下的「已安装扩展」中切换。模板新建本机配置副本，核对地址、填写密钥后再选用。检测到下架时停用对应技能，已经导入的模型不会被改写。

资源中心分发纯文本技能、无密钥模板及作者签名的桌面插件。桌面插件仅供 Mac 本机手动安装。版本不可覆盖，内容和目录各限 1 MiB。写入日志 `audit.jsonl` 记录操作、版本、摘要及提交状态。发布和下架 API 见[仓库协议](../superpowers/specs/2026-12-15-aria-desktop-runtime-design.md#42-仓库最小-api)。默认由用户检查和下载。按助手开启自动更新后，进入资源中心时会按 24 小时间隔检查更新。离线仍可使用已安装版本。

推荐使用[插件 SDK 与发布命令](plugin-sdk.md)创建、检查、锁定依赖并发布技能。桌面包使用 `desktop` 类型，按 `/v1/packages/desktop/{id}/{version}` 发布和下载。服务端校验作者签名，从包内容提取工具权限与作者信息，写入仓库签名目录。请先同步升级服务和客户端，无法识别桌面包类型的客户端会拒绝整个新目录。
