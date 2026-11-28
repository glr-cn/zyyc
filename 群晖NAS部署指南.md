# 佐雍云仓数据中心 · 群晖 NAS 部署指南

> 目标：把系统部署到群晖 NAS，**数据固定存在 NAS 硬盘上**。
> 以后发布/升级只更新代码，数据**一次都不用导出、不用恢复**——彻底摆脱 TraeSite 每次发布导数据的麻烦。

---

## 一、为什么这样能解决你的问题

| | TraeSite（现在） | 群晖 NAS（本方案） |
|---|---|---|
| 存储 | 每次发布换新容器，临时目录被清空 | 数据卷在 NAS 硬盘，永久保留 |
| 发布 | 必须导出数据 → 塞进包 → 新实例恢复 | 只重建容器，数据卷原封不动 |
| 风险 | 漏带恢复包 = 数据丢失 | 无此风险 |
| 成本 | — | 你已有 NAS，零成本 |

原理：Docker 的**数据卷（volume）** 把容器里的 `/data` 目录映射到 NAS 的真实文件夹。容器怎么删、怎么重建，这个文件夹里的数据都在。

---

## 二、准备工作（在群晖上）

### 2.1 安装 Docker

1. 打开群晖 **DSM** → **套件中心**
2. 搜索并安装 **Container Manager**（DSM 7.x，旧版叫 Docker）
3. 安装完成后打开 Container Manager

### 2.2 开启 SSH（可选，但推荐）

用 SSH 操作比图形界面方便很多。**Windows 10/11 自带 SSH 客户端，不用装任何软件。**

#### 第 1 步：在群晖 DSM 里开启 SSH

1. 浏览器打开群晖 DSM 桌面
2. **控制面板 → 终端机和 SNMP → 终端机** 选项卡
3. 勾选 **"启动 SSH 功能"**
4. 端口保持默认 **22**，点"应用"

#### 第 2 步：在 Windows 上打开 PowerShell

在你的电脑上，右键点击"开始"按钮（或按 `Win + X`），选择 **"Windows PowerShell"** 或 **"终端"**。

#### 第 3 步：输入连接命令

```powershell
ssh 你的NAS用户名@NAS的IP
```

例如用户名是 `admin`、NAS 的 IP 是 `192.168.1.100`：

```powershell
ssh admin@192.168.1.100
```

#### 第 4 步：确认并输入密码

- 第一次连接会问 `Are you sure you want to continue connecting (yes/no)?` → 输入 `yes` 回车
- 然后输入 NAS 密码（**输入时屏幕不显示任何字符是正常的**，输完直接回车）

#### 第 5 步：确认连接成功

出现类似 `admin@NAS名称:~$` 的提示符就说明连上了，之后可以敲本文档里的所有命令。

- **断开连接**：输入 `exit` 回车
- **不知道 NAS 的 IP**：DSM → 控制面板 → 网络 → 网络界面查看，或用"群晖助手 Synology Assistant"扫描

#### 常见问题

| 现象 | 解决 |
|---|---|
| `Connection refused` | SSH 没开启，或端口不是 22（回到第 1 步检查） |
| `Permission denied` | 用户名/密码错误；群晖禁止 root 直登，用平时登录 DSM 的账号 |
| `ssh 不是内部命令` | 老版本 Windows，改用 Xshell/Termius 等工具，新建会话填：主机=NAS IP、端口=22、用户名=NAS 账号 |

> 用 Xshell/Termius 效果一样：新建会话 → 主机填 NAS IP、端口 22、用户名填 NAS 账号 → 连接后输密码。

#### 需要管理员权限时

文档里的 `docker` 命令前加了 `sudo`。连上 SSH 后，执行 `sudo` 命令会要求输入一次密码（就是你上面输的 NAS 密码）。如果你的账号不在 sudo 列表里，直接去掉 `sudo` 试试；群晖的 admin 账号通常可以直接用 docker。

### 2.3 准备文件夹

在群晖 **File Station** 里，或 SSH 下创建：

```bash
# 假设卷名为 /volume1（多数群晖是 volume1，个别是 volume2，按你的实际情况改）
mkdir -p /volume1/docker/light-erp          # 放代码和配置
mkdir -p /volume1/docker/light-erp-data     # 放数据库（持久数据）
mkdir -p /volume1/docker/light-erp-data/backups
```

> ⚠️ 记下这两个路径，后面要用。如果你的是 volume2，把上面命令里的 volume1 换成 volume2。

---

## 三、上传项目文件到 NAS

把本地 `D:\数据中心网站\light-erp` 整个文件夹上传到 NAS 的 `/volume1/docker/light-erp`。

**方式 A（File Station，最简单）**：
打开 File Station → 进入 `/docker/light-erp` → 点"上传" → 选中整个 light-erp 文件夹内容（注意是**里面的内容**，不要嵌套一层 light-erp/light-erp）。

**方式 B（SSH + scp，快）**：
在 Windows PowerShell 里执行：
```powershell
scp -r "D:\数据中心网站\light-erp\*" 你的NAS用户名@NAS的IP:/volume1/docker/light-erp/
```

**关键**：确认这几个文件在 NAS 上存在：
- `/volume1/docker/light-erp/Dockerfile`
- `/volume1/docker/light-erp/docker-compose.yml`
- `/volume1/docker/light-erp/src/`
- `/volume1/docker/light-erp/public/`
- `/volume1/docker/light-erp/package.json`

> 提示：`node_modules`、`data` 这些本地文件夹**不需要**上传（镜像里会 npm install，数据单独放卷里）。上传时可以跳过它们，更快。

---

## 四、关键配置：修改 docker-compose.yml

在 NAS 上编辑 `/volume1/docker/light-erp/docker-compose.yml`，改成下面这份（**群晖专用版**）：

```yaml
services:
  erp:
    build: .
    container_name: zyyc-erp
    # 端口映射：左边是 NAS 端口，右边是容器内端口
    # 如果 NAS 的 3000 端口被占用，把左边改成 8080（即 8080:3000）
    ports:
      - "3000:3000"
    environment:
      PORT: "3000"
      NODE_ENV: "production"
      ERP_DB_PATH: /data/erp.db
      TZ: Asia/Shanghai
      # ★ 必须改成随机长串，固定不变（否则每次重建容器登录态全失效）
      # 生成方法见下方 4.1
      ERP_JWT_SECRET: "在这里填入你的随机长串"
    volumes:
      # ★ 核心：把 NAS 文件夹映射到容器 /data，数据永久保存在 NAS
      - /volume1/docker/light-erp-data:/data
    restart: unless-stopped
```

### 4.1 生成 JWT 密钥

SSH 登录 NAS 后执行：

```bash
openssl rand -hex 48
```

把输出的那串字符（96 个十六进制字符）填到上面 `ERP_JWT_SECRET` 的引号里。

> 这个密钥**必须固定**。以后无论怎么重启、重建容器，都用同一个，否则所有人会被强制重新登录。

---

## 五、首次启动（构建镜像 + 运行）

SSH 进入项目目录：

```bash
cd /volume1/docker/light-erp
sudo docker compose up -d --build
```

群晖 DSM 7 的命令可能是 `sudo docker-compose up -d --build`（老版本），如果 `docker compose` 报错就试 `docker-compose`。

首次会下载 Node 20 镜像 + npm 安装依赖，需要几分钟。看到容器状态变成 **运行中/Up** 就成功了。

验证：

```bash
curl http://127.0.0.1:3000/api/health
```

返回 JSON（含 `ok: true`）即正常。浏览器打开 `http://你的NAS的IP:3000` 应该能看到登录页。

---

## 六、★ 最重要的一步：把现有数据导入 NAS

这一步只需做**一次**。做完之后，数据就永远在 NAS 上，再也不用导了。

### 6.1 找到你的数据文件

你之前 TraeSite 每次发布用的数据续命包：

```
D:\数据中心网站\light-erp\data\erp.restore-from-local.db
```

**先确认这个文件在不在、大小是多少**。这就是你最后一份完整数据快照。如果线上因为掉线数据回退了，这份文件就是救命的。

> 如果本地没有，去最近一次成功的发布包里找同名文件。

### 6.2 停止容器

导入数据前先停容器，避免写冲突：

```bash
cd /volume1/docker/light-erp
sudo docker compose down
```

### 6.3 上传数据库文件到 NAS

把 `erp.restore-from-local.db` 上传到 NAS 的数据目录，并改名为 `erp.db`：

**方式 A（File Station）**：上传到 `/docker/light-erp-data/`，重命名为 `erp.db`

**方式 B（PowerShell scp）**：
```powershell
scp "D:\数据中心网站\light-erp\data\erp.restore-from-local.db" 你的NAS用户名@NAS的IP:/volume1/docker/light-erp-data/erp.db
```

### 6.4 设置文件权限（关键！）

群晖上容器需要能写这个数据库文件：

```bash
sudo chmod 777 /volume1/docker/light-erp-data/erp.db
sudo chmod -R 777 /volume1/docker/light-erp-data
```

> 777 是为了省事。如果懂权限，也可以改成容器运行用户（默认 root）可写即可。

### 6.5 重新启动容器

```bash
cd /volume1/docker/light-erp
sudo docker compose up -d
```

### 6.6 验证数据

浏览器打开系统，登录后检查：
- 客户资料条数对不对
- 订单/工时数据是否都在
- 调用 `http://NAS的IP:3000/api/health` 看返回的 `tables`/`rows` 信息

如果数据都在 —— **恭喜，从此以后发布再也不用导数据了！**

---

## 七、以后怎么升级（日常发布）

这是本方案最大的好处。以后改了代码，升级流程：

```bash
# 1. SSH 进入项目目录
cd /volume1/docker/light-erp

# 2. 用新代码覆盖 src/ 和 public/ 文件夹
#    （File Station 上传，或 scp，只覆盖代码文件）

# 3. 重建容器（数据卷不动，数据完全不受影响）
sudo docker compose up -d --build

# 4. 验证
curl http://127.0.0.1:3000/api/health
```

**全程不需要导出数据库、不需要恢复、不需要动 `erp.db`。**

> 如果代码是通过 git 管理的，升级就是 `git pull && docker compose up -d --build`，更简单。

---

## 八、公网访问（按需）

如果只在家/公司内网用，直接用 `http://NAS的IP:3000` 即可，跳过这节。

如果需要外网访问，三种方式（按推荐度）：

### 方式 A：群晖 QuickConnect / 反向代理（相对安全）
控制面板 → 网络 →  DSM 设置里配置反向代理，把某个路径转到 `http://localhost:3000`，再用 QuickConnect 或 DDNS 访问。

### 方式 B：DDNS + 端口转发
1. 控制面板 → 外部访问 → DDNS，申请一个域名（如 `xxx.synology.me`）
2. 路由器设置端口转发：外网某端口 → NAS 的 3000 端口
3. 用 `http://你的DDNS域名:端口` 访问

### 方式 C：内网穿透（无公网 IP 时）
用 Tailscale、ZeroTier、花生壳等。Tailscale 免费且较安全，推荐。

> ⚠️ 安全提醒：系统涉及业务数据，公网暴露时务必改掉默认密码 `admin123`，并考虑用 HTTPS。

---

## 九、数据备份（重要）

数据现在固定在 NAS 上，但也要防硬盘故障：

1. **群晖快照**：给 `/volume1/docker/light-erp-data` 所在共享文件夹开启**快照计划**（快照管家/Snapshot Replication），每天快照，误删可回滚。
2. **Hyper Backup**：把数据文件夹备份到另一块硬盘、USB、或云盘。
3. **系统内自动备份**：程序本身每 6 小时会在 `backups/` 生成快照（`/volume1/docker/light-erp-data/backups/`），保留最近快照。

---

## 十、常见问题

**Q1：容器起不来 / 一直重启？**
```bash
sudo docker logs zyyc-erp --tail 100
```
看日志报错。常见原因：端口被占用、数据文件权限不足、JWT 密钥没配。

**Q2：登录后频繁掉线/要重新登录？**
检查 `ERP_JWT_SECRET` 是否固定、每次重建是否用同一个值。

**Q3：数据库文件越来越大？**
正常，订单导入多了就会大。可以定期在系统里清理旧批次，或用 VACUUM 压缩（务必先停容器、先备份）。

**Q4：忘了改端口，3000 被占用？**
改 docker-compose.yml 里 `ports` 左边的值（如 `8080:3000`），然后 `sudo docker compose up -d`。

**Q5：怎么彻底删除重建（危险）？**
```bash
sudo docker compose down
# 千万不要删 /volume1/docker/light-erp-data（那是数据！）
sudo docker compose up -d --build
```

---

## 十一、迁移检查清单（照着打勾）

- [ ] NAS 安装 Container Manager / Docker
- [ ] 创建 `/volume1/docker/light-erp`（代码）和 `/volume1/docker/light-erp-data`（数据）两个文件夹
- [ ] 项目文件上传到 `/volume1/docker/light-erp`（含 Dockerfile、docker-compose.yml、src、public）
- [ ] 生成 JWT 随机密钥并填入 docker-compose.yml
- [ ] 修改 docker-compose.yml 的 volumes 路径为你的实际路径（volume1/volume2）
- [ ] `docker compose up -d --build` 首次启动成功
- [ ] `curl /api/health` 返回正常
- [ ] **停容器 → 上传 erp.restore-from-local.db 并改名 erp.db → 改权限 777 → 重启容器**
- [ ] 登录后确认数据完整
- [ ] 配置备份（快照 / Hyper Backup）
- [ ] （按需）配置公网访问、修改默认密码

完成以上步骤后，你的数据就永久固定在 NAS 上，以后发布**只更新代码、不动数据**。

---

## 十二、附录：异地访问 NAS（你人和 NAS 不在同一个地方时必看）

> 如果你的 NAS 在家/公司，而你人经常在外面，本节是**必须**的。
> QuickConnect 只能让你在浏览器里打开 DSM 管理页面，**不能 SSH，也不能让别人访问你部署的 ERP**。

### 12.1 先确认 DSM 版本

1. 用 QuickConnect 打开 DSM 桌面
2. 点**右上角的个人头像图标** → 选 **"关于" / "关于 Synology DSM"**
3. 弹出窗口显示版本号：
   - `DSM 7.2.x-xxxxx` → DSM 7.x
   - `DSM 6.2.x-xxxxx` → DSM 6.x
4. （也可在"控制面板"页面底部看到版本号）

### 12.2 异地组网方案：蒲公英（推荐，国内可用）

Tailscale 在国内通常连不上（登录依赖 Google/Microsoft/GitHub）。**蒲公英（贝锐）**是国内老牌组网服务，群晖可直接安装，免费版支持 3 台设备（NAS + 你的电脑刚好够）。

装好后，NAS 会获得一个**固定虚拟 IP**（如 `172.16.1.19`），无论你人在哪、NAS 真实 IP 怎么变，都用这个 IP：
- SSH：`ssh 你的NAS用户名@172.16.1.19`
- 访问 ERP：`http://172.16.1.19:3000`
- 不暴露公网端口，比端口映射安全

#### 安装方式 A：套件中心 / spk 包（DSM 7.x 优先）

1. DSM → **套件中心 → 搜索"蒲公英"** → 安装
   - 搜不到就去蒲公英官网下载页下载**群晖 NAS 版 spk 包**，在套件中心 → 手动安装
2. 打开蒲公英，用**贝锐账号**登录（没有就注册，或用蒲公英 App 扫码）
3. 界面会显示 NAS 的**虚拟 IP 和 UID**——记下虚拟 IP
4. 你的电脑装蒲公英 Windows 客户端，用**同一个账号**登录
5. 验证：命令行 `ping 172.16.1.19`，通了就成功

#### 安装方式 B：Docker 镜像（兼容所有 DSM 版本，包括 DSM 6.x）

1. DSM → Container Manager（Docker）→ 注册表 → 搜索镜像 `bestoray/pgyvpn` → 下载
2. 启动容器时：
   - 勾选"使用与 Docker Host 相同的网络"
   - 勾选"使用高权限执行容器"
   - 高级设置 → 环境 → 新增两个变量：`PGY_USERNAME` 和 `PGY_PASSWORD`（填贝锐账号密码）
3. 容器启动后，进入容器终端机，输入 `pgyvisitor` 调出控制面板查看虚拟 IP
4. 电脑端同样装蒲公英客户端登录，即可用虚拟 IP 访问

> 参考：[贝锐蒲公英 Docker 版群晖部署教程](https://sunlogin.oray.com/news/11655.html)、[群晖标准版蒲公英安装帮助](https://sunlogin.oray.com/news/47140.html)

### 12.3 保底方案：全程不用 SSH（纯图形界面）

如果蒲公英也装不上，可以全程图形操作：

| 要做的事 | 图形界面做法 |
|---|---|
| 上传项目文件 | File Station 网页上传；或用 Synology Drive Client 同步文件夹 |
| 创建/启动容器 | Container Manager 图形界面 |
| 执行命令行 | 控制面板 → 终端机和 SNMP → 勾选"启动 SSH"后，启用 DSM 内置"终端机"功能，**浏览器里直接有命令行窗口** |
| 外网访问 ERP | DSM → 控制面板 → 登录门户 → 高级 → 反向代理，把某个路径转到 `http://localhost:3000`，再用 QuickConnect 域名访问 |

> 注：QuickConnect 反代第三方应用时，个别应用会出现静态资源 404 白屏。我们的 ERP 使用相对路径，大概率正常，但需实测。参考：[群晖 QuickConnect 反代讨论](https://linux.do/t/topic/1047843/3)

### 12.4 关于 Synology Drive Client

Synology Drive Client 是**文件同步工具**（类似网盘），只能同步文件：
- ✅ 可用来把项目文件夹同步到 NAS（替代 File Station 上传）
- ❌ 不能 SSH
- ❌ 不能让浏览器访问部署的 ERP

所以它不是异地访问方案，只是传文件的辅助工具。异地访问仍需 12.2 的组网方案。
