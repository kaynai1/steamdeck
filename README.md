# SteamDesk

Steam 多账号管理 + 游戏库识别 + 饰品行情对照 + 批量上架工具。
本地 Electron 桌面应用，**不接触账号密码**，不做全自动挂单循环。

---

## 一、它到底做什么

一句话：**帮你看清"该挂多少钱"，然后把上架动作做成一个可控队列。**

```
登录 Steam（网页，手输密码）
        ↓  拿到 Cookie
扫描本地 loginusers.vdf → 识别你所有的 Steam 账号
        ↓
拉取库存（appid 730 / 570 / 252490 / 440）
        ↓
逐个对照 Steam 市场最低价 / 中位价
        ↓
按策略或手填，定出每件的挂单价，实时显示到手净收入
        ↓
确认后逐件上架，记录 listingid
        ↓
市场挂单页可下架；改价 = 下架后重新上架
```

---

## 二、安装

开发 / 构建需要 Node.js 22.12+（Electron 45 的 npm 包要求）。桌面运行时为 Electron 45（内置 Chromium 与 Node 22）。

```bash
npm install
npm start
```

打包 Windows 安装包：

```bash
npm run dist          # NSIS 安装版
npm run dist:all      # 同时构建 NSIS 安装版 + 免安装单文件
```

产物在 `release/` 目录。

---

## 三、第一次使用

### 1. 确认 Steam 路径

启动后看左下角。如果显示"未探测到"，点右上角齿轮 → 选择 Steam 安装目录
（通常是 `C:\Program Files (x86)\Steam`）。

### 2. 扫描账号

概览页点"扫描账号"。它会读 `config/loginusers.vdf`，列出这台机器上登录过的所有账号。

> 注意：只能看到**至少登录过一次**的账号。全新机器扫不出东西是正常的。

### 3. 获取市场 Cookie（拉库存/上架的必要条件）

账号管理页点某个账号的"登录"按钮 → 弹出 Steam 登录窗口 → 手输账号密码完成登录。

Cookie 会用系统密钥环（Windows DPAPI / macOS Keychain）加密后保存。
**如果你的系统不支持加密，程序会拒绝保存，而不是明文落盘。**

### 4. 拉库存并查价

饰品仓库页 → 选账号 → 选游戏 → "重新拉取" → "查询行情"。

查价是串行的，注意看进度提示。接口没有官方配额，**实测约每分钟 20 次后开始返回 429**，
程序会自动退避重试。

### 5. 定价与上架

- 选"跟随最低价 −¥0.01"这类策略，点"应用策略到全部"
- 或直接把价格**手填**进每行的输入框
- 每行右侧实时显示"到手"= 挂单价 ÷ 1.15（Steam 抽 15%）
- 勾选物品 → "批量上架" → 弹出总额确认 → 确认执行

### 6. 下架

市场挂单页 → "同步挂单" → 找到目标 → "下架"。

---

## 四、几个必须知道的坑

### 价格单位是"分"

上架接口的 `price` 字段单位是**分**。1286.00 元要传 `128600`。
代码内部统一用"元"进出，换算只在 `main/seller.js` 里发生一次。
少写一个零就是少赚 10 倍，所以这里不省事。

### 改价没有接口

Steam 不提供改价 API。所谓"改价"= 下架 + 重新上架，listingid 会变。
所以软件里的改价流程就是走这两个动作。

### 上架逐件发请求

`assetid` 是单件粒度，有 4 件就得发 4 次请求，没有批量接口。
默认间隔 4 秒，太快容易 429。

### 三道拦截

以下情况会**在上架前**被拦下，不会走到请求那一步：

| 情况 | 处理 |
|---|---|
| `marketable=0`（不可在市场出售） | 拦截 |
| `tradable=0`（交易冷却中） | 拦截，并显示什么时候解冻 |
| 无行情数据 | 拦截，要求手填 |
| 价格低于市场最低价的 70% | 拦截（防少打一个零） |
| 价格高于最低价 150% | 放行但警告"可能长期卖不掉" |

---

## 五、目录结构

```
steamdesk/
├── package.json
├── main.js                 主进程入口 + 全部 IPC 路由
├── preload.js              contextBridge 暴露 window.api
├── main/
│   ├── vdf.js              Valve VDF 键值解析器
│   ├── paths.js            Steam 安装目录探测
│   ├── store.js            设置 / 缓存 / 加密凭证
│   ├── steamAccounts.js    读 loginusers.vdf 扫描账号
│   ├── steamSwitch.js      一键切号（改 config.vdf + 重启客户端）
│   ├── steamLibrary.js     游戏库识别（acf + Web API）
│   ├── session.js          内嵌登录窗口抓 Cookie
│   ├── inventory.js        库存拉取 + 按 market_hash_name 聚合
│   ├── market.js           行情查价队列（限速 + 缓存）
│   ├── seller.js           构建上架计划 / 执行队列 / 下架
│   ├── scheduler.js        后台任务统一调度（去重 + 并发上限 + 统计）
│   ├── ipcSchema.js        IPC 参数边界与高风险通道 schema
│   ├── imageProxy.js       图片代理（sdimg:// 本地协议，外部封面按域名白名单代抓）
│   ├── net/                统一出站客户端、限速、熔断、备用接口、指标
│   ├── steamBridge.js      隐藏会话窗口（按账号 + 读/写通道）
│   └── license.js          授权层（自用全放行，预留收费版）
├── test/                   单测 + 故障注入（纯 Node，不需要 Electron 二进制）
└── renderer/
    ├── index.html          页面骨架
    ├── style.css           基础样式（深/浅色）
    ├── ios.css             iOS 17 风格外观层
    └── app.js              页面逻辑
```

---

## 六、账号切换原理

切号不是模拟登录，而是**改 Steam 自己的自动登录配置**：

1. 可选先关掉 Steam（配置被占用会写不进去）
2. 备份 `config/config.vdf`
3. 把 `InstallConfigStore.Software.Valve.Steam.AutoLoginUser` 改成目标账号
4. 重启 Steam 客户端

前提条件（缺一不可）：
- 该账号之前在客户端勾选过"记住密码"
- 存在对应的 `ssfn*` 凭证文件

不满足的话，切换会失败并告诉你具体缺什么，而不是静默失败。
**切换过程不读取、不存储、不传输任何密码。**

---

## 七、风险与边界

- 自动化操作 Steam 市场处于用户协议灰色地带，**账号风险由使用者承担**
- 同一 IP 下多账号高频操作容易被风控标记，建议间隔放长
- 价格填错无法撤回（只能下架重挂），这也是加了三道拦截的原因
- 本项目不提供任何自动交易、自动扫货、跨账号搬运功能

---

## 八、当前版本已知限制

- 仅支持 Windows / macOS 桌面端（需本机有 Steam 客户端）
- 游戏库"已拥有游戏"部分需要 Steam Web API Key（可选，不填则只看本地已安装）
- 行情查价受 Steam 限流影响，库存很大时需要分多次跑
- 授权层目前完全放行，收费版本需要自行接服务端校验

---

## 九、故障排查

### 设置 → 接口健康

- **接口**：最近 1 小时按 label 统计的成功率、P95、429 次数与最近错误码；
- **限速令牌桶**：查价 / 订单簿 / 历史 / 社区四个桶的实时速率、等待数、暂停剩余时间；
- **会话通道**：每个账号的读 / 写隐藏窗口状态（窗口上限 8 个，超出回收最久未用的）；
- **熔断**：连续失败的接口会暂停 30 秒，期间请求直接返回 `E_CIRCUIT_OPEN`；
- **备用接口**：查价 / 订单簿的备用数据源冷却状态；
- **接口自检**：逐项发真实请求（公开查价、市场搜索、登录态、我的挂单、历史行情）。

限速参数可以直接在下方输入框调整（5–240 次/分），保存后立即生效。

### 常见错误码

| 错误码 | 含义 | 处理 |
|---|---|---|
| `E_NET_TIMEOUT` | 网络超时 | 检查代理 / 网络，稍后重试 |
| `E_NET` | 连接失败、DNS、代理断开 | 检查 `loginProxy` 与系统代理 |
| `E_RATE_LIMIT` | Steam 429 | 等提示的秒数；软件已全局暂停该类请求 |
| `E_UPSTREAM_5XX` | Steam 服务异常 | 已自动退避重试，仍失败就稍后再试 |
| `E_AUTH` | 登录态失效 | 到「账号管理」重新网页登录 |
| `E_BRIDGE_LOAD` | 会话窗口打不开 | 检查网络/代理；软件会自动重建窗口，代理类错误（如 -130）会先临时切直连重试一次 |
| `E_CIRCUIT_OPEN` | 接口连续失败被熔断 | 等 30 秒自动恢复，或查看健康页原因 |
| `E_BAD_ARGS` | IPC 参数未通过校验 | 页面被注入或调试工具乱调；正常操作不会出现 |
| `E_UPDATE_HASH` | 更新包校验失败 | 已删除下载文件，去 GitHub Releases 手动下载 |

### 日志与诊断

- 日志目录：`%APPDATA%/steamdesk/logs`（macOS 为 `~/Library/Application Support/steamdesk/logs`），保留 30 天，单日超过 5MB 自动切分；
- 日志写入前会统一脱敏 `steamLoginSecure`、`sessionid`、`ssfn`、`Bearer`、API Key 等字段；
- 设置 → 备份与恢复 → 导出诊断包：包含脱敏设置、最近日志、网络指标、限速/熔断/通道状态；
- 需要逐请求排查时，用 `STEAMDESK_NET_DEBUG=1` 启动，会额外记录每条请求的 label / 状态 / 耗时 / trace id。

### 数据备份

- 每天自动把 `settings.json`、`cache.json`、`secrets.bin`、会话备份复制到 `backup/YYYY-MM-DD/`，保留 7 份；
- 旧单分区迁移到每账号分区之前，会把整个 userData 目录快照到 `backup/pre-migration-<时间>/`（跳过缓存与日志，保留最近 3 份）；
- 手动搬家仍用「设置 → 备份与恢复」，不包含加密凭证（换机器也解不开）。

### 代理工具关闭后报 -130

Clash / v2rayN 退出后，Windows 的系统代理开关通常已经关掉，但 Chromium 可能还缓存着启动时读到的 `127.0.0.1:7890`，所有请求报 `-130 ERR_PROXY_CONNECTION_FAILED`。

从 2.7.3 起，会话窗口首次遇到 `-130 / -102 / -105 / -118` 等代理类错误时会：

1. 解析当前分区实际使用的代理并探测端口是否有人监听；
2. 临时把该账号分区切成直连（10 分钟，不改设置）并重载一次；
3. 仍然失败时，错误信息里写明代理端点和「已临时改用直连仍失败」。

要恢复按设置走代理，到「设置 → 登录窗口代理」重新保存或点「重新加载」即可。

### Steam 社区打不开（挂卡 / 市场行情）

`steamcommunity.com` 在国内经常被 DNS 污染或直接超时，表现为：

- 「Steam 挂卡」提示连不上社区徽章页；
- 「查价与挂机」的最低在售价读不到，页面停在「正在读取 Steam 社区市场行情…」；
- 社区市场相关的查价、挂单接口失败。

从 2.7.5 起：

- 查价与挂机遇到第一个社区请求失败就停止，不再逐个等超时；页面顶部显示一条统一说明，游戏列表和封面照常显示；
- 挂卡读取失败时，会先自动探测本机代理（Clash / v2rayN / Watt Toolkit / Steamcommunity 302 的代理模式，端口 1242 与 26501 也在探测范围），找到可用代理就自动启用并重试一次；
- 仍然失败时，按提示打开 **Watt Toolkit（Steam++）** 或 **Steamcommunity 302** 的「Steam 社区加速」，再点「读取进度 / 刷新行情」即可。这两个开源工具的做法都是在本机做 hosts 重定向或本地反代，软件不需要额外配置。

### 封面不显示 / 加载很慢

图片统一走 `sdimg://` 本地协议，由主进程代抓：

- 游戏封面优先走 `media.st.dl.eccdnx.com`（Steam 中国 CDN），带 hash 的新素材先降级到同一 AppID 的裸文件名（`header.jpg` / `capsule_231x87.jpg`），再试 `shared.*.steamstatic.com`；
- GOG 封面改用官方缩放图（`_product_card_v2_mobile_slider_639.webp`，2MB → 20–40KB），每日促销一页 40+ 张不再互相拖慢；
- 图片抓取先走 Node 直连，失败再用 Chromium（需要代理时生效）；每个域名单独熔断，几张死链不会让整页图片一起空白；并发上限 6，单张最长 25 秒，不会永久占住队列。

### 商店公开接口偶发超时

Chromium 网络栈偶尔会把本机其实能访问的商店接口报成 `net::ERR_CONNECTION_TIMED_OUT`（同一时刻 Node 直连正常），表现是每日促销里「Steam 0 个」。

从 2.7.6 起，公开 GET 接口（商店 `featuredcategories`、在线人数、免费领取、促销等）在 Chromium 传输层失败后，会用 Node 直连再试一次，单次最多 8 秒。需要登录态的请求、`steamcommunity.com` 和图片代理不做这个兜底，避免把网络问题误报成「登录已失效」或白等超时。

### 更新包下载

- 检查更新走 `api.github.com`，匿名额度用尽时自动换直连出口、再回退 `releases.atom`；
- 下载前并行探测「直连 + 内置加速镜像」各取 256KB 样本测速，选最快源；直连不慢于最快源 70% 时优先直连；
- 按 HTTP Range 切成最多 4 段并行下载，单连接被限速时能明显叠加带宽；分片断点续传，连接空闲 45 秒自动重试；
- 分片只要还有进展就一直续传（连续 8 轮一个字节没多下才放弃，总时限 45 分钟），进度只增不减；3 秒没有新数据时界面显示「连接中断，正在续传」；
- 同一时间只允许一个下载，重复点「下载并安装」不会并行跑两条流程；关掉弹窗再打开会接上正在进行的进度；
- 下载完用 GitHub API 返回的 SHA-256 `digest` 校验（老 Release 回退同目录 `SHA256SUMS.txt`），不匹配直接删除；
- 走镜像但拿不到校验依据时不会自动运行安装程序，只打开所在文件夹；
- 设置 → 版本更新 可填自定义镜像前缀（如 `https://hk.gh-proxy.com/`，或用 `https://镜像地址/{url}` 形式）。

---

## 十、开发与测试

```bash
npm install
npm test          # 单测 + 故障注入（本地 HTTP 服务，不需要 Electron 二进制）
npm run test:soak # 额外跑 500 次混合请求浸泡
npm start
```

测试覆盖：

- `test/limiter-test.js`：令牌桶速率、优先级、429 处罚；
- `test/circuit-test.js`：熔断阈值、半开探测、401/429 不参与熔断；
- `test/endpoints-test.js`：备用接口解析（搜索、挂单片段、直方图）；
- `test/inventory-fallback-test.js`：库存老接口 URL 与结构转换；
- `test/scheduler-test.js`：后台任务去重、并发上限、超时与统计；
- `test/ipc-schema-test.js`：外链协议、参数边界、原型污染与上架计划；
- `test/migration-backup-test.js`：分区迁移前整目录快照与跳过目录；
- `test/updater-download-test.js`：镜像拼接、分段计划、选源优先级、SHA256SUMS 资产名；
- `test/image-proxy-test.js`：外部封面走 `sdimg://ext` 的域名白名单与协议限制、GOG 缩放图优先、Steam 封面改写为国内 CDN / shared 镜像；
- `test/partition-test.js`：每账号分区隔离；
- `test/bridge-smoke.js`：桥接超时、重建、A/B 账号与读写通道隔离；
- `test/net-client-test.js`：错误归类、重试、指标、429 处罚、Chromium 失败后的 Node 直连兜底；
- `test/fault-injection.js`：5xx 重试、429、挂起、连接重置、熔断与浸泡。

CI 在 `.github/workflows/ci.yml`，push 到 `main` 或开 PR 时在 `windows-latest` 上跑 `npm ci && npm test`。
