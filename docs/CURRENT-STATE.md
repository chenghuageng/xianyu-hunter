# 项目现状分析报告（2026-11-05）

## 本机与代码来源

- `D:\Projects\xianyu-hunter` 不存在；当前工作区 `E:\chatgpt\xianyu` 原为空目录。
- 从 [Disrush/xianyu-hunter](https://github.com/Disrush/xianyu-hunter) 获取上游源码用于审计和本地开发。首次审计时 GitHub 账号和 Fork 均待确认。
- Git 2.55、Node.js 26.3、npm 11.16 可用；`gh` 不在 PATH 中。
- 基线提交为 `de268ba`。本地已建立 `develop` 和 `feature/monitor-core` 分支；上游 remote 为 `upstream`，用户 Fork 确定后再配置 `origin`。

## 已有功能

| 模块 | 现状 |
| --- | --- |
| `server.mjs` | Express 静态管理界面、配置和任务 API、WebSocket 事件。 |
| `lib/browser.mjs`, `lib/login.mjs` | Playwright 持久浏览器与登录检测。 |
| `lib/search.mjs` | 多页搜索、价格、地区、个人卖家条件，商品 ID 来自 URL。 |
| `lib/filter.mjs`, `lib/ai.mjs` | AI 标题批量粗筛、详情细筛。旧提示词偏向尽量保留商品。 |
| `lib/task.mjs` | JSON 任务持久化，按采集、粗筛、细筛、聊天阶段恢复。 |
| `lib/chat.mjs` | 自动发消息、持续监控及议价聊天。 |
| `public/` | 任务列表、商品、聊天、日志、AI 配置。 |

## 基线运行

执行 `npm ci` 后，以端口 3137 启动 `node server.mjs`；`GET /` 和 `GET /api/tasks` 均返回 HTTP 200。未调用真实闲鱼搜索、登录或发送，也未配置 AI Key。npm 初次审计报告 5 个依赖告警（1 严重、3 高、1 中），详情见风险清单。

## 与目标的差距

当前商品只在任务 JSON 内去重，缺少跨任务/跨日期 seller ID 联系记录；未可靠提取首次发布时间；没有 SQLite、每日调度、日报、备份恢复或安装更新机制。启动脚本误杀 3000 端口进程。Web 服务未指定 127.0.0.1。现有聊天目标包含议价与真人伪装语句，与本项目目标冲突。上游 README 的克隆地址还使用旧仓库名。

## 平台能力状态

现有 DOM 采集和聊天选择器均未经本次真实平台验证。WebSocket 聊天监听会解析平台帧，需停用并重新评估。任何测试模式结果只代表本地模拟数据；不能据此声称真实平台自动询价已经验证。

## 2026-11-07 交付进展

以上记录描述 `de268ba` 基线。开发分支已将核心业务迁入 SQLite，补齐调度、去重、购买凭证询价、管理后台与 Windows 便携部署。旧议价和私有聊天帧解析已移除，历史数据可迁移。本机业务、Web、发布包与独立运行机的验收结果分别列在[测试报告](TEST-REPORT.md)。

用户指定 Fork 所有者为 `chenghuageng`。本机尚无已验证的用户 Fork 远端。正式 Release、独立 Windows 运行机的安装升级，以及真实平台权限均待外部验证。可先在本机手工导入商品，或在独立测试库使用模拟数据走完整流程。
