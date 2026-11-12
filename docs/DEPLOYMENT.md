# Windows 部署

## 部署包与代码来源

本项目基于 Disrush/xianyu-hunter 二次开发，保留 Express、Playwright、现有管理界面与业务模块。版本唯一来源是 `package.json`。上游基线声明 MIT，但没有完整 LICENSE 文件；对外正式发布前应确认上游授权文本。包内 `THIRD-PARTY-NOTICES.md` 记录来源，Node 与 npm 依赖许可证随包保留。

开发机使用 Node.js 22.16 或更新版本，执行：

```powershell
npm ci
npm test
node --test scripts/delivery.test.mjs
node scripts/build-portable.mjs
```

产物位于 `dist/XianyuMonitor-v<版本>-portable-win-<架构>.zip`，旁边附带同名 `.sha256` 文件。包自带构建机的 Node runtime 与应用依赖，不需要第二台电脑安装 Node、Git、npm 或 Codex。重复构建必须显式增加 `--replace`。正式发布应使用受支持的 Node LTS 构建并重新验证；当前机器实测 runtime 版本由构建输出记录。

需要完整离线 Chromium 时使用：

```powershell
node scripts/build-portable.mjs --with-browser --replace
```

默认包不包含浏览器二进制。需要平台浏览器功能时，联网执行包内 `install-browser.bat`，下载的 Chromium 存储于用户数据目录的 `browsers`。浏览器运行文件与登录数据 `browser-data` 是两个不同目录。平台接入仍需独立获得授权并验证，安装 Chromium 不等于开放真实自动询价。

## 第二台电脑首次安装

1. 将开发机 `dist` 中的 ZIP 与同名 `.sha256` 一同复制到第二台电脑。用户自己的仓库发布正式 Release 后也可从该 Release 下载。用 PowerShell `Get-FileHash -Algorithm SHA256 <ZIP路径>` 比较校验值。
2. 解压到当前用户可写的固定目录，例如 `%LOCALAPPDATA%\Programs\XianyuMonitor`。保持顶层文件完整；不要只复制 `start.bat`。一键升级需要安装目录及其父目录的写权限，不建议普通用户放在 Program Files。
3. 双击 `start.bat`。脚本启动后台服务，健康检查成功后打开浏览器。通常为 `http://127.0.0.1:3000`；端口被其他程序占用时自动尝试 3001—3009，并打开实际端口。
4. 配置 AI、任务和主运行节点。默认数据目录为 `%LOCALAPPDATA%\XianyuMonitor`；可通过 `XIANYU_MONITOR_DATA_DIR` 指定其他绝对路径。
5. 需要平台浏览器时安装 Chromium，并在第二台电脑重新登录。不要复制开发机 Cookie、browser-data 或 API Key。
6. 可双击 `install-startup.bat` 创建当前用户的登录启动任务、每日 06:50 唤醒任务、桌面与开始菜单快捷方式。这是用户主动安装操作，开发验收只运行 Preview，不会替用户注册开机任务。

关闭浏览器不会退出后台服务。包内 `stop.bat` 停止服务，`restart.bat` 重启服务，`status.bat` 显示运行状态。开发目录可执行 `node scripts/service.mjs start|stop|restart|status`。控制器只控制经过实例 ID、PID 和随机 token 验证的本系统服务，不会按端口杀死无关程序。

## 定时运行与电源

应用内调度默认北京时间 07:00、07:30、07:50。Windows 任务计划程序负责恢复后台进程，应用调度负责业务任务与幂等控制。

默认的免密模式以当前已登录用户身份运行。若要求重启后无人登录也能监测，在目标机以有任务注册权限的运行账户执行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-startup.ps1 -AtBoot -Shortcuts`。此模式注册系统启动和每日 06:50 两个触发器。仅在本机 Windows 凭据对话框输入同一账户的密码（不是 PIN）；任务计划程序保管凭据，应用文件和日志不保存密码。账户需要“作为批处理作业登录”的权限；若系统策略禁止，选用登录模式或请管理员配置权限。两种模式使用同一任务名，切换模式会替换旧计划。真实目标机仍需重启验证。

关机时无法运行，深度睡眠与硬件唤醒能力也不保证执行。请在 06:50—08:10 保持开机、联网、不休眠。

查看计划安装内容或卸载计划：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-startup.ps1 -Preview
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-startup.ps1 -AtBoot -Preview
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-startup.ps1 -Remove
```

同一闲鱼账号只启用一个主执行节点；本地 SQLite 无法为多台电脑提供全局发送锁。

## 数据与卸载

代码、runtime、依赖放在安装目录。数据库、AI 配置、日志、备份、浏览器登录信息均放在用户数据目录。部署构建采用文件白名单，不收集 `data`、`.env`、浏览器资料、Git 历史或数据库。

迁移电脑前先停止业务、导出数据库备份，在新机器通过备份恢复。AI Key 手工重新配置，平台重新登录。数据不要经过 GitHub。

卸载时先运行 `stop.bat`、移除启动任务，然后删除自己解压的程序目录与快捷方式；用户数据默认保留。删除数据应由用户另行明确操作。

## 验证范围

在解压后的目录双击 `verify-installed.bat`，即可用包内 `runtime/node.exe` 执行离线安装验收。脚本使用临时测试目录和模拟商品、卖家及回复，不访问平台、不改正式数据库。它会启动后台、验证版本及 SQLite 健康状态、打开本地管理页面和概览 API、执行两轮扫描并验证第二轮新增联系为零、停止测试实例并清理临时目录，输出 JSON 结果。请记录目标电脑的输出再启用正式定时任务。

已提供本机隔离安装/更新测试与 portable 构建。真实验收结果见测试报告。未在独立干净的 Windows 10/11 电脑上测试，不将本机临时目录测试表述为第二台电脑已经通过。正式运行前需在目标电脑验证开机任务、唤醒、电源策略、Chromium、端口和实际账户登录。
