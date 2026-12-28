# 发布、升级与回退

[构建](setup.md) · [验证命令](testing.md) · [验收记录](../delivery.md) · [安装说明](../user-guide/desktop.md)

本页是发布检查清单。当前桌面代码基线为 0.2.28，尚未完成公开分发验收。路线图中的阶段号不可直接当作已发布版本。

## 发布前

1. 确认目标提交和工作区。核对[待发布说明](../../.changeset/)、受影响包、协议和数据迁移。按变更说明列出权限变化、用户动作及已知限制。
2. 核对[桌面包](../../apps/desktop/package.json)、[Rust 包](../../apps/desktop/src-tauri/Cargo.toml)、[Tauri 配置](../../apps/desktop/src-tauri/tauri.conf.json)和锁文件中的版本。Changesets 管理的包版本不能代替原生版本核对。
3. 运行通用检查及受影响的真实端回归，记录跳过原因。使用临时数据演练首次启动、重启、模型失效和未知写入核对。
4. 保留已验证的构建产物，备份适用的数据目录、账号文件和配套密钥。桌面钥匙串访问与签名身份有关。禁止用生产库试验降级。

## Mac 交付

- 在目标架构上执行 `make desktop-build`。[打包脚本](../../apps/desktop/build-desktop.mjs)默认替换项目内旧包。需保留旧包时使用独立输出目录。
- 对默认路径执行 `codesign --verify --deep --strict --verbose apps/desktop/src-tauri/target/release/bundle/macos/Aria.app`。记录架构、版本、签名类型、校验结果和公证状态。本机签名验证不证明已通过 Apple 公证。
- 使用 Developer ID 签名时，将签名后的应用打包为 ZIP，运行 `xcrun notarytool submit Aria.zip --keychain-profile "配置名" --wait`。确认状态为 `Accepted` 后，对原应用运行 `xcrun stapler staple Aria.app` 和 `xcrun stapler validate Aria.app`，再将带公证票据的应用重新压缩为分发用 ZIP，在交付记录登记公证结果。Developer ID 证书的申请周期与费用、以及凭据的准备不在仓库内。
- 对实际分发压缩包执行 `shasum -a 256 文件名.zip`，通过可信渠道给出校验值。在无开发工具的 Mac 验证首次安装、升级、钥匙串、日历权限和无 CLI 直连。
- 升级与回滚演练：在同一台无开发工具的 Mac 上从上一版本升级到当前版本，核对历史、目录授权、钥匙串授权和日历权限；回退到旧版前确认数据格式兼容，否则按[故障与回退](#故障与回退)在隔离目录恢复匹配版本的备份并核对数据。另记录支持的 macOS 版本与架构矩阵。
- 缺 Developer ID、公证或干净机器验收时标明限制，不将本机打包结果表述为正式公开发行。发布前核对固定本机签名与独立钥匙串组件的验收记录（首次授权、升级后复用、拒绝或失败时停止启动）。

## 故障与回退

停止分发有问题的包，保留出错版本、脱敏日志和回执。先确认是否有未核对的文件或日历写入。仅在数据格式兼容且已验证时换回旧程序，否则在隔离目录恢复匹配版本的备份并核对数据。不要重放未知写入。将结果记录到[交付记录](../delivery.md)。

## 本机构建与钥匙串签名

运行 `pnpm desktop:build` 生成本机签名的应用，当前未公证。默认输出到 `apps/desktop/src-tauri/target/release/bundle/macos/Aria.app`。新包通过签名、运行时和日历权限等检查后才会替换旧包，项目构建目录中只保留最新的一份 Aria。同版本重打也会替换，不会用低版本覆盖高版本。构建或校验失败时保留原包。

**更新后复用钥匙串授权**　macOS 可以按可执行文件的代码哈希区分钥匙串授权，即使本机自签名证书相同，更新主程序也可能触发新的询问。固定签名后，Aria 用独立的 `Aria Keychain` 组件访问设备密钥。普通界面、运行时和版本号变更不会改变这个组件。

- 已有代码签名证书时，运行 `security find-identity -v -p codesigning`，核对身份，再运行 `pnpm desktop:signing <40 位证书指纹>`。
- 没有证书且允许更改当前用户的证书信任设置时，运行 `pnpm desktop:signing --create-local`。这会在登录钥匙串创建自签名的 `Aria Local Code Signing` 证书和不可导出的私钥，并请求当前用户仅对代码签名信任该证书。它不授予 HTTPS 或系统级信任。此证书可签署其他本机代码，请仅对可信源码使用。普通打包和应用启动均不会创建证书或更改信任。
- 然后运行 `pnpm desktop:build`。首次打开应用时，核对系统弹窗中请求方为 `Aria Keychain`、钥匙串项目为 `local.aria.desktop` 后，选择「始终允许」。只选「允许」仅对本次有效。更换证书、修改组件或编译工具链导致组件代码哈希变化、重置钥匙串或更改系统策略后可能需要重新授权。开发命令 `pnpm desktop` 不使用这份打包签名。

主程序启动前核对随包组件的 SHA-256。组件通过内核提供的进程身份核对调用方、证书、应用标识和应用包完整性，只通过进程间的私有连接返回 Aria 的设备密钥。验证失败或拒绝授权时停止启动，不会改用其他程序重试。文件、日历和工具操作的授权规则保持不变。

构建偏好文件 `~/Library/Application Support/Aria Build/signing-identity` 只保存公开证书指纹。固定的证书不可用或签名不符时会停止打包，保留现有构建。若创建时取消信任，已导入的证书会保留，可在「钥匙串访问」核对刚才输出的指纹和代码签名信任设置，再按指纹选择。无需删除原有设备密钥。

打包结束会自动清理本次 Rust 编译目录、桌面端编译结果、临时运行时、界面和 Tauri 生成文件，保留依赖和 Node 下载缓存。自定义 `CARGO_TARGET_DIR` 在项目构建目录之外时，只替换指定输出位置的 Aria，不扫描其他目录。
