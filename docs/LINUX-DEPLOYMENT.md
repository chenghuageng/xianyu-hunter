# Linux 部署指南（家庭局域网 / Tailscale + 飞书提醒 + noVNC）

本指南适用于在家里 24 小时开机的 Linux 主机（Debian / Ubuntu / Armbian / NAS / 软路由等）部署闲鱼小米 12S Pro 监测助手，通过纯内网或 Tailscale 网页访问，并配合飞书群机器人接收实时提醒。

> **平台边界提醒**：本版本真实闲鱼自动搜索、自动发消息和自动读回复仍处于未授权占位状态；部署后可长期稳定运行监测中心、手工导入分析、定时调度演练、备份恢复与飞书提醒，也可通过 noVNC 手动打开官方首页维护登录态。不要把服务端口或 noVNC 端口直接映射到公网。

---

## 方案 A：Docker Compose + Xvfb / noVNC（推荐）

适合无桌面环境的 Linux 服务器，内置 Node.js 24、Playwright Chromium、中文字体与 noVNC，必要时可直接在浏览器里远程操作 Chromium 扫码登录。

### 1. 准备配置文件

```bash
cd xianyu/deploy/linux
cp env.example .env
chmod 600 .env
nano .env
```

关键配置建议：
- `HOST=0.0.0.0`、`ALLOW_PRIVATE_NETWORK=true`：自动放行局域网私网 IP、`100.64.0.0/10`（Tailscale IP）与 `*.ts.net` / `*.local` 域名，同时拒绝公网跨域请求。
- `XIANYU_ACCESS_PASSWORD=你的口令`：强烈建议设置，开启网页登录口令保护。
- `NOVNC_PASSWORD=你的VNC密码`：建议设置，避免局域网未授权查看浏览器画面。
- `XIANYU_NOVNC_URL=http://<你的Linux内网或Tailscale地址>:6080/vnc.html`：填写后网页右上角会出现快捷入口。
- 可选仅绑定指定网卡：在 `.env` 中增加 `WEB_BIND_IP=192.168.1.50` 或 `WEB_BIND_IP=100.x.y.z`（`NOVNC_BIND_IP` 同理）。

### 2. 构建并启动

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f
```

浏览器打开 `http://<Linux局域网IP或Tailscale地址>:3000` 即可进入监测后台。

### 3. 在无界面 Linux 上通过 noVNC 手动登录

当需要手工打开闲鱼官方首页维护登录态时：
1. 浏览器打开 `http://<Linux地址>:6080/vnc.html`（若设置了 `NOVNC_PASSWORD` 则输入密码）。
2. 在宿主机执行：
   ```bash
   docker compose exec xianyu-monitor node scripts/manual-login.mjs
   ```
3. Chromium 窗口会出现在 noVNC 网页画面中，扫码登录完成后关闭浏览器窗口即可退出该命令。浏览器资料保存在持久化卷 `/data/browser-data` 中，不会随代码升级丢失。

### 4. 更新与备份

- **更新代码**：
  ```bash
  git pull
  cd deploy/linux
  docker compose up -d --build
  ```
- **数据备份**：可在网页“备份”页一键备份；SQLite 数据库、备份与配置都在 Docker 持久化卷 `/data` 内。

---

## 方案 B：原生 Linux + `systemd`（轻量部署）

如果主机已有 Node.js `>= 22.16`（推荐 Node 24 LTS）且不需要容器化：

```bash
# 1. 创建运行用户与数据目录
sudo useradd --system --no-create-home --shell /usr/sbin/nologin xianyu
sudo mkdir -p /opt/xianyu-monitor /var/lib/xianyu-monitor /etc/xianyu-monitor
sudo chown -R xianyu:xianyu /var/lib/xianyu-monitor

# 2. 部署代码并安装依赖
sudo cp -a . /opt/xianyu-monitor
cd /opt/xianyu-monitor
sudo npm ci --omit=dev
sudo chown -R xianyu:xianyu /opt/xianyu-monitor

# 3. 配置环境变量
sudo cp deploy/linux/env.example /etc/xianyu-monitor/env
sudo sed -i 's|XIANYU_MONITOR_DATA_DIR=/data|XIANYU_MONITOR_DATA_DIR=/var/lib/xianyu-monitor|' /etc/xianyu-monitor/env
sudo chown root:xianyu /etc/xianyu-monitor/env
sudo chmod 640 /etc/xianyu-monitor/env
sudo nano /etc/xianyu-monitor/env

# 4. 安装并启动 systemd 服务
sudo cp deploy/linux/xianyu-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now xianyu-monitor
sudo systemctl status xianyu-monitor
```

查看日志与升级：
```bash
journalctl -u xianyu-monitor -f
# 升级
cd /opt/xianyu-monitor && sudo -u xianyu git pull && sudo -u xianyu npm ci --omit=dev && sudo systemctl restart xianyu-monitor
```

---

## 飞书自定义机器人配置步骤

1. 在飞书创建或打开一个专门接收提醒的群聊 → 群设置 → **群机器人** → **添加机器人** → **自定义机器人**。
2. 复制生成的 **Webhook 地址**（形如 `https://open.feishu.cn/open-apis/bot/v2/hook/...`）。
3. 强烈建议勾选 **签名校验**，复制生成的 **密钥（Secret）**。
4. 打开本系统网页后台 → **设置** → **飞书提醒设置**：
   - 勾选 **启用飞书机器人提醒**；
   - 粘贴 Webhook URL 与签名密钥 Secret；
   - 可选填写 **后台访问地址**（如 `http://192.168.1.50:3000` 或 Tailscale 地址），飞书卡片底部将附带一键跳转链接；
   - 按需自由勾选触发场景（待询价商品、A/B 凭证回复、全部回复、异常告警、每日汇总日报），并设置异常冷却分钟数与北京时间免打扰时段；
   - 点击 **保存飞书设置** → 点击 **发送测试通知**，群里收到绿色测试卡片即配置成功。

> **安全说明**：Webhook 与签名密钥保存在用户数据目录的独立文件 `notify.secret.json`（权限 `0600`）中，或通过环境变量 `XIANYU_FEISHU_WEBHOOK` / `XIANYU_FEISHU_SECRET` 注入，**不会写入 SQLite 数据库及其备份文件**，也不会回传明文给浏览器。
