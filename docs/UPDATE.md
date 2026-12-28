# 更新、回滚与发布

## 发布准备

版本仅修改 `package.json`，同步锁文件后测试并重新构建。使用自己的 GitHub Fork，发布标签 `v1.0.0` 等正式版本；Release 必须同时附带：

```text
XianyuMonitor-v1.0.0-portable-win-x64.zip
XianyuMonitor-v1.0.0-portable-win-x64.zip.sha256
```

SHA256 文件由构建器生成，内容格式为 `<64位摘要>  <ZIP文件名>`。后台更新设置填自己的 `owner/repository`。系统不会以原作者仓库作为更新来源，不会自动创建 Fork、推送 main 或发布正式 Release。GitHub 账号确认和正式发布按用户任务书另外确认。

## 应用内更新

更新中心调用 GitHub 最新稳定 Release，显示当前版本、最新版本、发布日期、说明与安装状态。只接受严格的三段版本号，忽略预发布版本。支持公开 GitHub 仓库；第一版不保存 GitHub 私有仓库 Token。

一键升级仅用于带 `.portable-install.json` 的 portable 目录。数据必须位于程序目录外，程序和父目录必须可写。北京时间 07:00—08:00 拒绝启动更新，活动任务先停止/完成后才可更新。

实际执行顺序：

1. 暂停调度与业务写入，创建 SQLite 一致性备份及配置快照。
2. 从已配置仓库的 Release 获取 ZIP 与 SHA256；限制官方 HTTPS 下载域名、大小和重定向次数，校验文件名与摘要。
3. 把更新计划和分离的 PowerShell 更新器放到用户数据 `updates/<jobId>`，旧服务保持暂停业务的状态。
4. 更新器再次校验摘要，检查 ZIP 路径和解压总大小，在程序目录同一磁盘暂存候选，核实 portable 标识、架构和包内版本。准备成功且旧服务确认交接后才退出旧服务。
5. 将旧安装目录移动为同级 `.previous-<jobId>`，把新目录放到原位置。
6. 新版本以暂停调度状态启动，服务在启动时执行数据库迁移。
7. 检查本机健康接口、实例身份、版本和数据库状态；通过后激活调度，记录成功。
8. 新版本启动或健康检查失败时停止对应进程，恢复旧目录、数据库和配置，再启动旧版本。失败包与旧数据快照保留便于排查。

`updates/last-result.json` 记录 `staging`、`checking`、`success`、`rolled_back`、`failed` 或 `recovery_required`。下载/验证失败会恢复原调度。旧安装和升级快照不会自动立即删除，因此需要足够磁盘空间；用户确认稳定后可通过文件管理器清理旧版本。

SHA256 检测传输损坏，校验文件与 ZIP 来自同一 GitHub Release。它不替代发布者身份签名。当前没有 Authenticode 签名，也没有实现断电时的跨目录事务；强制断电、磁盘损坏、杀掉更新器或权限突变可能需要人工恢复。正常安装/迁移/健康失败路径已经实现自动回滚。

## 手动恢复

若显示 `recovery_required`，先确认对应后台进程停止，保留全部 `updates/<jobId>` 内容。该目录有 `plan.json`、数据库快照、配置快照、启动日志和结果。旧代码通常在安装目录同级 `.previous-<jobId>`，失败代码在 `.failed-<jobId>`。根据计划恢复旧安装与数据，再运行旧版 `start.bat`。不要把正在打开的 SQLite 文件直接覆盖，也不要删除联系记录。

源码开发阶段可在自己的开发分支同步代码后 `npm ci`，必要时安装 Chromium，随后重启。源码目录的更新按钮不会替代 Git 操作，也不会修改 Git 分支。运行数据不随 Git/Release 同步。

## 服务对接契约

- `GET /api/health`：返回 `{ok,app:'XianyuMonitor',version,database:'ok',instanceId,pid}`，版本取 package.json。
- `POST /api/service/stop`：核验 `X-Xianyu-Control` 与环境变量控制 token 后优雅退出。
- `POST /api/service/activate`：候选更新启动时解除调度暂停；同样核验 token。
- 启动环境 `XIANYU_MONITOR_UPDATE_BOOT=1`：迁移与健康检查阶段禁止自动执行业务。
- `UpdateManager` 接受 `prepareUpdate`、`resume`、`shutdown` 生命周期；`prepareUpdate` 返回 `{databaseBackup,databaseFile}`，必须已暂停业务写入。
- 界面可通过 `status()`、`check()`、`apply()` 获取状态、检查和发起更新，控制 token 不应返回到浏览器页面。

执行 `node --test scripts/delivery.test.mjs` 验证版本窗口、Release 查询、源码升级保护、真实分离进程更新成功与失败回滚。测试使用临时 SQLite 联系记录和本地模拟服务，不调用真实平台，不安装开机任务，也不发布 GitHub Release。
