# 架构说明

## 运行边界

应用运行在 Windows 本机，Express 只监听 `127.0.0.1`，浏览器用于管理。业务数据在用户目录，代码与运行时在安装目录。SQLite 是第一版的唯一业务数据库；不包含云同步或跨电脑协调服务。

```mermaid
flowchart LR
  W[Windows 任务计划程序] --> S[本地后台服务]
  U[本机 Web 后台] --> S
  S --> T[北京时间调度]
  T --> R[MonitorRunner]
  R --> A[Search / Message / Reply 适配层]
  R --> F[规则与可选 AI 筛选]
  F --> D[(SQLite)]
  D --> I[首次询价草稿与联系保护]
  I --> D
  R --> P[回复分类]
  P --> D
  D --> B[备份与日报]
```

真实平台适配器目前为未验证/受限；测试适配器使用本地模拟商品与回复。`TEST_MODE=true` 的发送适配器只能生成模拟结果。`PRODUCTION_MODE=true` 是未来真实接入的必要条件之一，不等同于平台授权或验证通过。

## 上游复用与改造原因

| 模块 | 职责与处理 |
| --- | --- |
| `server.mjs`、`public/` | 延续 Express/WebSocket/静态网页架构，增加监测管理入口；旧任务历史继续可读。 |
| `lib/config.mjs`、`lib/ai.mjs` | 延续 OpenAI compatible 服务商配置与调用，数据目录改为用户目录。 |
| `lib/browser.mjs`、`lib/login.mjs`、`lib/search.mjs` | 复用持久浏览器供用户手工打开官方首页。浏览器入口要求显式手工模式，并拦截测试模式。旧搜索代码与监测执行路径隔离。 |
| `lib/task.mjs`、`lib/chat.mjs`、`lib/filter.mjs` | 旧任务和对话快照保留，可在归档中查看。监测服务使用新筛选规则；原聊天模块改为导出凭证询价与回复分析，已移除旧任务的自动议价执行及私有聊天帧解析。 |
| `lib/monitor.mjs` | 新监测流程，负责持久化、筛选、去重、草稿与回复，不依赖旧议价状态机。 |

新增监测流程的原因是旧任务 JSON 内的商品去重无法保证跨任务、跨天 seller_id 联系唯一；旧聊天又在发送之后才周期性保存，崩溃窗口可能导致重发。SQLite 的事务及唯一约束用于约束这两个关键行为。

最低 Node.js 版本提高到 22.16，使用内置 `node:sqlite` 及其备份功能，避免在普通 Windows 运行机编译数据库原生扩展。语言和 Web/浏览器技术栈保持不变。

## 核心模块

| 文件 | 责任 |
| --- | --- |
| `lib/paths.mjs` | 用户数据位置与环境变量覆盖。 |
| `lib/db.mjs` | 表结构、参数化查询、事务、商品/卖家去重、联系保护、迁移与备份恢复。 |
| `lib/product-rules.mjs` | 型号、配件与出售规则；AI 分类；首次发布时间与北京时间判断。 |
| `lib/inquiry.mjs` | 根据描述生成发票/订单询价，发送前预留联系。 |
| `lib/reply.mjs` | 回复 A—G 分类及商品状态更新所需结果。 |
| `lib/adapters.mjs` | 模拟适配器及默认受限平台适配器。 |
| `lib/monitor.mjs`、`lib/scheduler.mjs` | 单轮监测、设置验证、调度时刻、并发防重与补跑。 |
| `lib/updater.mjs`、`scripts/` | 版本检查、portable 构建、后台服务管理、Windows 自启与分离升级进程。 |

## 数据约束

`products.platform_product_id` 唯一；`sellers.seller_id` 为主键。昵称只是显示字段。缺失可靠 seller_id 的商品不能进入首次询价。

发送前在 `BEGIN IMMEDIATE` 事务中检查成功历史和联系保护，再写入 `reserved` 记录。成功后在事务中登记成功和等待回复；明确失败允许安全重试；异常、超时或崩溃留下的未知结果保留保护，不自动再次发送。`contact_history` 对同一卖家的成功首次联系设置唯一约束。

“至少一次发现商品”和“最多一次首次联系尝试”采用不同策略。商品重新发现更新最后发现时间；联系结果不确定时宁可交人工核实，也不能把未知结果当作未发送。

```mermaid
stateDiagram-v2
  [*] --> new
  new --> rejected: 明确不符合
  new --> pending_review: 信息或首次时间不可靠
  new --> pending_contact: 符合且无历史联系
  pending_contact --> seller_contacted: 发送前发现历史保护
  pending_contact --> contacting: 事务预留
  contacting --> waiting_reply: 确认成功
  contacting --> pending_review: 发送结果未知
  contacting --> pending_contact: 明确未发送
  waiting_reply --> has_invoice
  waiting_reply --> has_order
  waiting_reply --> no_proof
  waiting_reply --> seller_refused
  waiting_reply --> closed: 人工停止跟进
```

状态图描述业务含义；部分瞬时发送状态由 `contact_history`/`contact_guards` 表保存，不要求每次都成为持久商品状态。重复商品不会另建一条 `duplicate_product` 商品，重复次数应由任务记录/报告表达。

## 时间、故障与升级

所有“当天”判断显式使用 `Asia/Shanghai`。数据库保存时间戳，显示时转换为北京时间。首次发布、编辑、活跃与擦亮不互相替代，AI 不提供可信时间证据。

调度进程存活时按配置时刻运行；Windows 计划任务恢复后台进程。断点恢复重试尚未完成的商品，先查询持久联系记录。系统只提供单运行节点设计，本机事务不能阻止另一台电脑用独立数据库联系同一卖家。

升级先冻结业务写入并备份，再由独立进程替换代码。候选版本迁移后在暂停状态完成健康检查，成功才激活调度；失败恢复旧代码与数据。详细过程及断电等限制见 [UPDATE.md](UPDATE.md)。
