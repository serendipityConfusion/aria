# 第四阶段 · 日历写入、回执核对和机器人契约

> 日历流程参考。文中配对和远程设备描述仅适用于旧客户端。新版使用[本机日历](../../user-guide/calendar.md)。 [当前架构](../../architecture/overview.md) · [权限说明](../../architecture/permissions.md)

已配对 Mac 在首次实际使用日历时通过 EventKit 直接申请访问。无需在 Aria 设置中添加或绑定日历。时间按上海时区解释，支持查询空档和创建单次日程。暂不支持邀请、重复事件、修改或删除已创建的日程。确认前的“修改”和“取消”只作用于当前提案。

## 从需求到日程

1. 用户发送“明天下午帮我留一段时间写周报”。Agent 检索到 [calendar.schedule](../../../plugins/calendar/manifest.yaml)。如果缺少时长，模型先追问。用户补充“一小时，尽量早点”。
2. 模型提交 `calendar.create` 候选参数。示例中的上海本地日期假设为 2026 年 12 月 14 日。

   ```json
   {"title":"写周报","start":"2026-12-15T14:00","duration":60,"until":"2026-12-15T18:00"}
   ```

3. Tools 校验已注册的版本、契约摘要、参数和策略。时长为 5 至 480 分钟，窗口最长 24 小时，标题最多 80 个字符。开始时间必须在将来。明确指定时刻时省略 `until`，固定检查该时段。查询 `calendar.free_busy` 使用相同的时间字段，无需标题，结果直接返回空档。
4. 助手级授权默认关闭。用户身份、设备配对、工具范围、操作类型和系统访问权限始终检查。开启后，两个助手按工具和日历目标分别申请。允许创建工具包含为本次创建检查空档的能力，仍须逐次确认。撤权、切换助手、更改目标日历或收到新消息会使尚未执行的旧确认失效。
5. Mac 用 EventKit 仅查询目标日历。跳过已取消或标记为空闲的事件，按时间顺序找到最早连续空档，向上取整到分钟。若 14:00–14:30 被占用，示例会给出 14:30–15:30。其他日历的冲突不在检查范围内。
6. 服务端冻结该时段、标题、日历、设备和版本，在对话中展示确认卡。有效期为 5 分钟且不晚于开始时刻。确认后再次复核。Mac 保存前检查空档，发生冲突即停止，不能自行移动用户已确认的时间。EventKit 的空档查询和保存是两次系统调用，其他应用仍可能同时新增事件。
7. 成功答复由服务端依据回执生成。若无法确定结果，明确显示“日程待核对”。没有可靠依据时不能宣称成功或未执行。

## 模块与事务

| 模块 | 契约与职责 |
| --- | --- |
| Channels | 从请求身份确定用户、助手与会话，校验 Origin 和 CSRF。网页通过独立的 UserActions 入口处理确认 |
| Agent | 锁定会话队列，协调任务修订、动作去重、状态投影和 SSE 事件。等待确认时不占用执行线程 |
| Access | 校验模型入口、用户工具、设备配对和目标日历，管理助手授权。日历授权匹配设备、逻辑日历目标和工具，单次授权还匹配任务和调用编号 |
| Tools | CalendarTools 只允许静态注册的两个工具。校验提案、生成卡片、复核、派发、核对，依据结果生成文案 |
| Tasks | CalendarLedger 持有加密记录及状态迁移，数据库唯一索引限制每个会话同时只能有一个未终结日历调用 |
| Devices | CalendarTransport 只对已配对且完成同步的电脑开放，校验连接、请求号、调用号、设备和策略修订 |
| Audit | 追加授权、检查、确认、派发、核对和异常记录。写入审计包含策略、授权开关、设备、日历、不含正文的确认与回执引用及耗时 |

任务主状态与日历调用分开保存。快照将待确认投影为 `waiting_confirmation`，确认后为 `running`，结果不明为 `reconciling`。任务对应的 `write` 字段包含当前卡片。确认消费、动作去重、时间线和审计在同一事务提交。后台执行器另开短事务登记派发并提交，然后才发送设备请求。网络等待期间不持有数据库事务。

| 原状态 | 条件 | 下一步 |
| --- | --- | --- |
| permission | 审批通过 | preparing |
| preparing | 预检成功 | 查询结束，或进入 prepared |
| prepared | 用户确认且复查通过 | confirmed |
| prepared | 取消、修改、过期或策略不符 | cancelled，旧卡失效 |
| confirmed | 取得唯一派发资格，派发前审计提交 | dispatching |
| dispatching | 可信成功或明确拒绝 | succeeded 或 failed |
| dispatching | 超时、断线、重启、结果未提交 | reconciling，按原调用查询 |
| reconciling | 找到回执、确认未执行或人工核实 | succeeded 或 failed |

审计未通过时阻止确认或派发。派发登记后，即使结果事务回滚也不能重新创建。已派发或待核对时，服务端拒绝停止、删除和覆盖该会话的请求。删除已结束的对话会删除对应任务及日历调用明细，保留独立审计记录，系统日历中的事件保持不变。

## Web 动作

`POST /api/conversations/:id/actions` 沿用当前助手和用户作用域。请求体只接受动作编号、调用编号、卡片修订和选择。手工标记成功可附带已有回执编号。普通消息和模型工具参数不能提交确认。

```json
{"actionId":"action_1","callId":"call_1","revision":3,"choice":"confirm"}
```

- `confirm` 确认原提案，`edit` 作废原提案并等待补充，`cancel` 结束当前任务。
- `reconcile` 立即查询原回执。超出执行截止时间及 5 秒时钟余量后，用户可在系统日历人工核实，二次确认 `succeeded` 或 `not_executed`。无设备回执的人工结案会标记人工来源。
- 同一动作重复提交返回 204，不会重复执行。相同动作号替换内容、过期卡片或错误修订返回 409。额外参数返回 400。其他助手无权查看或操作该会话。
- `bindCalendar` 和 `unbindCalendar` 仅兼容旧版手动选择的目标。客户端不能用这些操作修改系统默认日历，网页不能指定原生 EventKit 标识。

## Mac 传输与存储

沿用[设备协议](2026-12-14-aria-device.md)的签名握手、策略同步和连接校验。0.1.4 起，Mac 声明 `calendarVersion: "1.0.0"` 和 `systemCalendar: true`。同一台设备此前已明确绑定且标识和别名保持一致的日历沿用原目标。其余情况使用逻辑目标 `system-default`，在执行时解析为 EventKit 的默认新事件日历。旧版未完成绑定的选择不会自动获得授权。`calendarBound` 仅表明存在可路由的目标，不能证明 macOS 已授权。旧客户端仍遵守原有规则。

只有通过工具范围、策略版本、助手授权、期限和参数校验的 `probe` 可以触发系统完全访问请求。启动、配对、打开设置、创建写入和核对回执均不弹出新授权请求。不会枚举或上传日历列表。等待系统响应时继续处理心跳和策略更新，恢复前复核原请求。系统拒绝、限制、超时或无可写目标时，在对话中给出相应提示。用户手动重试会重新预检，不能复用旧确认。

对默认日历的创建预检在本机加密保存目标标识及时间段，按设备、助手、任务、调用和策略版本隔离，五分钟后失效。写入前确认默认目标未改变，改变则返回 `CALENDAR_CHANGED`。保存结果不明时只在原日历核对，绝不改写其他日历。

服务端消息类型为 `calendar`。每次传输有独立的 `requestId`，同一次操作的 `callId` 保持不变。固定字段还包括设备、助手、任务、日历、策略修订、工具、版本、截止时间及参数摘要。设备以 `calendarResult` 响应。

| mode | 发往 Mac 的业务内容 | 允许的行为 |
| --- | --- | --- |
| probe | 毫秒时间戳 start、end、until | 仅查空档，返回 FREE 和 start，不传日程标题 |
| create | 已确认的标题、起止时间，until 固定为 end | 复查原时段，至多一次调用系统保存 |
| lookup | 无 params，携带原参数摘要 | 只查询原调用及原事件标记 |

服务端用数据目录中的 `device-receipt.key` 加密日历调用记录。备份数据库时须单独安全备份该密钥。聊天原文、确认后的答复仍按对话规则保存，后续问答及压缩可使用。现有日历事件的标题、备注和参会人不回传。选择云端或共享日历时，新建事件按日历账户的同步和共享规则可见。

Mac 使用独立 SQLite 表，先写入 `received` 接收记录，原子切换为 `writing` 后才能调用 EventKit 保存。结果按设备密钥加密，长期保留去重依据。回执号取自系统事件标识的 SHA-256 摘要。新事件的 URL 字段保存 `aria://calendar/<callId>`，用于外部写入后本机回执未能保存的核对。重连时先同步策略。服务端重启、设备同步及周期扫描均可触发核对。

- 核对时若仍为 `received`，原子关闭该调用并返回未执行。迟到的执行器无法再进入 `writing`。
- 已有本机回执时直接返回。调用号相同但参数或目标改变时拒绝执行。
- 本机有写入标记但无回执时，只有仍有原日历权限才能查询事件标记。事件被移动、删除、未同步或服务商移除 URL 时，缺少标记不能证明未执行。
- 本机没有调用记录时，只有超过原截止时间与时钟余量后才能判定未执行。电脑拒绝迟到的创建请求。两端系统时钟应开启自动同步。
- 设备明确拒绝或已知未执行时可结束。未知状态下严禁调用只读工具的自动重试路径。创建与预检的单次请求预算为 30 秒，核对请求为 5 秒。

## Mac 原生日历模块

从桌面端 0.1.6 起，日历操作由 Swift 6 实现。服务端与设备间的协议仍为 `1.0.0`。配对、原日历绑定和待核对的回执沿用原有存储格式。

- [Rust 日历入口](../../../apps/desktop/src-tauri/src/calendar.rs)校验策略、工具、任务、参数摘要和期限，负责固定目标、持久化去重与回执。模型无法直接调用原生接口，写入仍须经服务端逐次确认和审计。
- [Swift 入口](../../../apps/desktop/src-tauri/native/macos/Bridge.swift)同步解码本机 JSON 请求。无效或已过期的请求在创建 `EKEventStore` 前返回。[CalendarService](../../../apps/desktop/src-tauri/native/macos/Calendar/CalendarService.swift) 通过 `CalendarBackend` 契约查询忙闲、检查事件标记和保存日程。只有 [EventKitBackend](../../../apps/desktop/src-tauri/native/macos/Calendar/EventKitBackend.swift) 接触真实日程。保存前再次校验访问权、可写目标和截止时间。
- [CalendarPermission](../../../apps/desktop/src-tauri/native/macos/Calendar/CalendarPermission.swift) 通过 `PermissionGate` 合并并发申请。macOS 14 及以上申请完全访问，早期系统使用兼容接口。需要弹窗时先返回 `ACCESS_PENDING`，异步回调仅清理等待状态。后续预检重新校验策略并查询系统授权，回调本身不能触发写入。
- 从 0.1.7 起，Swift 直接导出 `aria_calendar` 并管理每次调用的自动释放池。Rust 在调用期间持有输入，Swift 用 `strdup` 分配返回值，Rust 解析后用 `libc::free` 释放。项目无需维护 Objective-C 源文件。
- Swift 的 `do/catch` 处理常规错误。[Rust 调用处](../../../apps/desktop/src-tauri/src/calendar.rs)通过 `extern "C-unwind"` 和 `objc2::exception::catch` 捕获传播到调用边界的 `NSException`。此类异常、空指针、无效响应或无法确认的保存结果均按 `UNKNOWN` 处理。禁止向服务端发送原生标识、系统异常详情或查询到的日程内容。

[构建脚本](../../../apps/desktop/src-tauri/build.rs)按目标架构编译 Swift 静态库，运行时使用系统 Swift 库。Intel 最低部署目标为 macOS 10.14.4，Apple Silicon 为 11.0。`pnpm desktop:build` 还会检查应用的动态库依赖、签名、日历权限与用途说明。

## 机器人预留接口

[BotChannel](../../../apps/server/src/modules/channels/contract/index.ts) 只提供接收消息和订阅更新。接入层负责验签，并用已验证的平台、用户、会话解析内部 Scope。未绑定、身份切换或绑定撤销时拒绝访问。平台消息编号与来源共同生成幂等标识。订阅先监听再按事件序号回放，转发助手回复、等待、错误和返回网页确认的提示。没有机器人审批接口、匿名回调或平台 SDK。

## 验收

- [服务端场景](../../../apps/server/src/composition/calendar.test.ts)覆盖重复确认、权限变更、过期、冲突、审计回滚、重启恢复及人工核对。可用独立 PostgreSQL 实例检验并发确认。
- `pnpm desktop:test` 先用 [Swift 测试](../../../apps/desktop/src-tauri/native/macos/Tests/CalendarTests.swift)验证空指针、返回字符串生命周期、权限申请、连续冲突、默认目标变更、保存前复核、查重与回执缺失，再运行 [Rust 测试](../../../apps/desktop/src-tauri/src/calendar.rs)验证重复投递、参数替换、崩溃恢复与空档边界。无效和已过期的请求经过 Rust 到 Swift 的真实调用。与[跨边界示例](../../examples/receipt-reconcile.test.mts)对照验证。
- [Web 联调](../../../e2e/devices.spec.ts)使用 Rust 测试客户端和临时日历替身，验证按需授权、拒绝、改口、确认、断线、核对、审计和窄屏布局。[机器人测试](../../../apps/server/src/composition/bot.test.ts)验证追问、补充、去重、续订与身份撤销。
- 自动测试不访问个人系统日历。真实系统权限弹窗与具体账户的同步行为需在目标 Mac 使用专门的测试日历验收。
