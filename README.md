# 闲鱼小米 12S Pro 智能监测与询价系统

基于 [Disrush/xianyu-hunter](https://github.com/Disrush/xianyu-hunter) 二次开发的 Windows 本地 Web 应用。目标是发现当天首次发布的完整小米 12S Pro，排除错误商品，对未联系过的卖家生成购买凭证询价，并保存后续回复。

**本地可用；真实闲鱼搜索、发送和回复读取均未获授权验证。** 可导入已合法取得的商品，筛选、生成询价、登记人工发送、录入回复并导出日报；也可在独立测试库走完模拟流程。版本以 `package.json` 为准。本地版本未发布为 GitHub Release。

## 可以使用的本地功能

- 多关键词、价格、地区、个人闲置、包含/排除词与采集数量设置。
- 规则与可选 AI 两级筛选；无法证明首次发布时间的商品进入“发布时间待核实”。
- SQLite 商品与稳定 seller_id 去重；发送前事务检查，发送结果不确定时保留保护记录。
- 发票、原始购买渠道、订单截图询价草稿；已知渠道或发票信息时调整提问。
- 卖家回复 A—G 分类、商品/卖家/联系历史、任务状态和日报。
- 北京时间默认 07:00、07:30、07:50 调度，暂停、立即运行和中断后继续处理。
- 用户数据目录、每日数据库备份、恢复、Windows 后台启动控制与 portable 构建工具。

各功能的实际测试结果以 [测试报告](docs/TEST-REPORT.md) 为准。真实平台授权、自己的 GitHub Fork、正式 Release 和第二台干净 Windows 的验证仍需外部条件。

## Windows 使用者：portable 启动

1. 取得最终验收后的 `XianyuMonitor-v<版本>-portable-win-x64.zip` 和对应 `.sha256`，核对 SHA256。
2. 解压至当前用户可写的固定目录，如 `%LOCALAPPDATA%\Programs\XianyuMonitor`。不要把用户数据放在程序目录内。
3. 双击 `start.bat`。包内自带 Node.js 与依赖，第二台电脑不需要 Codex、Git 或 npm。
4. 健康检查成功后浏览器打开本机后台，通常为 [http://127.0.0.1:3000](http://127.0.0.1:3000)。占用时启动器尝试备用端口，不结束其他应用。
5. 在“设置”填写监测条件、运行时间与可选 AI 配置。

关闭浏览器不会退出后台。使用包内 `status.bat`、`stop.bat`、`restart.bat` 查看状态、停止或重启。完整说明见 [Windows 部署](docs/DEPLOYMENT.md)。当前尚未在独立干净的 Windows 10/11 电脑完成安装验收。

## 开发者：源码运行

本次工作区为 `E:\chatgpt\xianyu`；初次检查时 `D:\Projects\xianyu-hunter` 不存在。从上游基线 `de268ba` 继续开发，`upstream` 只用于拉取；指定的 Fork 所有者是 `chenghuageng`。在 Fork 创建并核实之前，不向远端推送。

开发环境需要 **Node.js 22.16 或更新版本**。升级最低版本是为了使用 Node 内置 `node:sqlite` 及其一致性备份能力，减少 Windows 原生 SQLite 扩展编译依赖；继续使用 JavaScript、Express、WebSocket 和 Playwright。

```powershell
npm ci
npm test
node scripts/service.mjs start --open
```

前台调试可用 `npm start`，按 Ctrl+C 退出。开发分支使用 `develop` 与 `feature/*`；不要在 `main` 长期开发。

## 首次配置与 AI

在后台“设置”填写服务商、OpenAI compatible Base URL、模型名和 API Key。支持 OpenAI、DeepSeek、Qwen、SiliconFlow、Moonshot、OpenRouter 和自定义兼容端点；模型是否可用以供应商实际账号权限为准。更换供应商后同时确认地址与模型名。

Windows 上用当前用户的 DPAPI 加密保存 API Key，界面只显示掩码。输入留空会保留原值。换电脑或 Windows 用户时重新输入密钥；数据库、备份和旧配置仍须私下保管。

AI 未配置时仍可启动、管理历史和执行基础规则。AI 请求失败不会删除业务数据；信息不足或分析失败的商品保留待核实。AI 判定不能把“最近活跃/擦亮/编辑”当作首次发布时间。

## 监测、询价与回复

默认关键词为“小米 12S Pro”“小米12S Pro”“小米12spro”“12S Pro”“12spro”“Xiaomi 12S Pro”，价格不限。“当天”按 `Asia/Shanghai` 的当天 00:00 至任务执行时间计算。需要缩短范围时，在设置填写最近 1—24 个小时，跨过北京时间零点的商品仍会排除。

未验证的平台搜索会在任务记录中说明限制。手工导入或测试数据必须保留稳定商品 ID 和 seller_id；昵称不能代替 seller_id。只有来源明确的首次发布时间才能用于“今日首次发布”判定。

首次运行前，在“卖家历史 → 登记以前联系过的卖家”粘贴已核实的稳定 `seller_id`，每行一个，勾选确认后登记。可在发现商品之前登记；实际聊天日期未知时留空。后台不能自行读取既往闲鱼聊天，请先核对本地历史的覆盖范围。

符合条件的商品生成礼貌的凭证询价草稿。在平台能力开放前，由用户在闲鱼人工发送，再在后台明确登记“已人工发送”。不要在尚未发送时登记成功。对成功、预留或结果不确定的历史联系，系统阻止重复首次询价；同一卖家换商品也不例外。

卖家回复可在后台录入并分类为：A 有发票、B 有官方订单、C 其他凭证、D 无凭证、E 稍后提供、F 未明确回答、G 拒绝提供。分类只表示卖家的文字声明，不证明凭证真实，也不替代人工购买判断。

如果只想先看完整流程，双击 `scripts\test-mode.bat`，打开概览后点“立即运行”。它使用独立的模拟数据、卖家、回复与测试库；退出可在概览点击“退出后台服务”。演练对实际卖家没有影响。

需要手工登录时，可先运行 portable 包内 `install-browser.bat`，再双击 `scripts\manual-login.bat`。此入口只打开官方首页，由用户自行登录；不会自动访问聊天页。第二台电脑必须重新登录，不复制 Cookie 或 `browser-data`。手工登录及 `PRODUCTION_MODE=true` 都不能代替真实自动搜索/发送授权。本次未执行真实账号登录。

## 定时与主运行节点

后台可修改时刻、暂停调度或立即运行。同一任务不能并发重复执行。默认早间任务以 08:00 前完成为目标，失败原因会保留，下一轮继续处理未完成商品。

双击 `install-startup.bat` 可注册当前用户登录启动及 06:50 计划任务。若要求重启后无人登录也能运行，请按部署说明在目标机注册 `-AtBoot` 模式并重启验证。关机或深度睡眠可能错过扫描，请在 06:50—08:10 保持开机、联网、不休眠。[Windows 部署](docs/DEPLOYMENT.md)

**同一个闲鱼账号只指定一台主运行电脑。** 全新正式数据目录默认关闭主节点，独立演示模式默认启用。 在“设置”中只对运行机启用“主运行节点”，开发机关闭。第一版数据保存在各自本地，没有跨电脑中央锁。开发机测试使用独立测试目录，不与运行机同时执行真实业务。

## 数据、日志与备份

测试模式默认使用独立的 %LOCALAPPDATA%\XianyuMonitor-Test，显式指定的数据目录优先。正式用户数据目录：`%LOCALAPPDATA%\XianyuMonitor`。包含 `database.sqlite`、`config.json`、`logs`、`backups`、`browser-data` 和服务/更新状态。需要自定义位置时，在启动前设置 `XIANYU_MONITOR_DATA_DIR` 为绝对路径，并在后续启动、备份、更新时保持一致。

后台“备份”支持立即备份、查看和恢复。每日备份至少保留最近 7 份，升级和恢复前额外备份。不要直接复制正在写入的 SQLite 主文件；使用应用备份功能取得一致性快照。旧 `data/tasks.json` 会先保留备份，再事务迁入 SQLite，源文件不会删除。

日志查看后台任务页或数据目录 `logs`。提交问题前检查内容并去除账号、凭证和个人信息。恢复旧备份后应核对备份之后的实际联系，避免把较旧业务数据当成最新历史。详见 [数据迁移](docs/DATA-MIGRATION.md) 和 [故障排查](docs/TROUBLESHOOTING.md)。

## 构建、第二台电脑升级

```powershell
node --test scripts/delivery.test.mjs
node scripts/build-portable.mjs
# 重建同版本产物：增加 --replace
# 打包 Chromium：增加 --with-browser
```

构建输出在 `dist`，使用文件白名单排除用户数据和浏览器登录资料。源码升级先备份，再同步自己的开发分支、运行 `npm ci` 并重启。portable 更新使用自己的 GitHub Release，校验包、备份数据、安装、迁移、健康检查和失败回滚。北京时间 07:00—08:00 拒绝开始更新。详见 [升级流程](docs/UPDATE.md)。

代码通过自己的 Fork/Release 同步；数据库、API Key、聊天记录和 Cookie 不通过 GitHub 同步。目标仓库为 `chenghuageng/xianyu-hunter`，正式 Release 应由账号所有者确认后发布。

## 文档与授权

- [需求基线与验收清单](docs/REQUIREMENTS.md)
- [架构说明](docs/ARCHITECTURE.md)
- [部署](docs/DEPLOYMENT.md)、[Linux / Docker / 飞书部署](docs/LINUX-DEPLOYMENT.md)、[升级](docs/UPDATE.md)、[数据迁移](docs/DATA-MIGRATION.md)
- [测试方法](docs/TESTING.md)、[测试报告](docs/TEST-REPORT.md)
- [安全说明](docs/SECURITY.md)、[故障排查](docs/TROUBLESHOOTING.md)
- [初始审计](docs/CURRENT-STATE.md)、[风险清单](docs/RISKS.md)

上游 `package.json` 声明 MIT，但基线未附完整 LICENSE 文件。正式对外分发前应确认上游授权文本；构建包保留来源说明及 Node/npm 依赖许可证。仓库中的上游历史截图不作为本版本真实平台测试证据。
