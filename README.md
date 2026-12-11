# 车站导向牌批次校样台（BATCH-197）

印制班导向牌批次的校样与签认应用，使用 **React 19 + TypeScript + Vite 6** 实现。工程包含两个互不复用测量路径的视图：

1. **三块牌到货校样签认台**（默认 `/`）：P01/P02/P03 的到货记录、本区字形子集实绘验签、记录持久化与传输/位移核验（既有主任务，`scripts/verify.mjs` 40/40）。
2. **窄板 120 牌 · 24px 超宽名单（制版用）**（`#/overwidth`，本题新增）：同批 120 张牌按各自 90/143 CSS px 槽宽，用当前版字体**最终成形后 24 CSS px** 的浏览器实测字宽判定超宽（恰好等宽仍可用）；去重后每版每次检查只测量 33 种符号串（硬上限 42 次），A→B→A 冷开 Chromium 协议由 `scripts/overwidth-verify.mjs` 自动核验，**实测 A 版超宽 41 张、B 版超宽 82 张，39/39 断言通过**。

| 牌号 | 版次 | 区域 | 站码 | 中阿对照文案 | 字形子集 | 首次到货记录 |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | **A 版** | 0 · 车站入口 | B12 | 出口 B12 · المخرج | `fonts/A-0.woff2`（成对符号 36px@40） | `delivery/A-0.json` → `active:true` |
| P02 | **B 版** | 1 · 换乘通道 | C04 | 换乘 C04 · التحويل | `fonts/B-1.woff2`（成对符号 60px@40） | `delivery/B-1.json` → `active:true` |
| P03 | **B 版** | 2 · 服务柜台 | D09 | 服务 D09 · الخدمة | `fonts/B-2.woff2`（成对符号 60px@40） | `delivery/B-2.json` → `active:false`，复查 `delivery/B-2-retry.json` → `active:true` |

B 版符号沿用原 PUA 编号（`U+E100/E105`、`U+E300/E305`、`U+E500/E505`），但字形轮廓与字宽与 A 版不同（A 每字前进 450/1000 em、成对 36px；B 每字 750/1000 em、成对 60px，均为 40 CSS px 字号）。

题目附件 `/task-input/fixture.zip` 中的到货记录、`widths-A/B.json` 字宽表与三个本区字形子集已纳入本工程 `public/`，构建时原样发布到 `dist/`。

## 修订点（相对题给旧台）

旧实现 `fixture-src/src/main.tsx` 的问题与本修订的对应处理：

1. **跨区域/跨版次混料**：旧代码对每块牌都同时加载 `X-full` 与**另一版** `Y-full` 字体，P01 也要等 B 版全量字体，慢料拖住整批。
   → 每块牌只加载**本区字形子集** `fonts/<版次>-<区域>.woff2`，三条核验流水线完全独立、并发执行；P03 缺料不影响 P01/P02 签认。
2. **未到齐也能签认**：旧“签认”按钮始终可点，P03 首次记录 `active=false` 时仍可签。
   → 签认按钮仅在 `phase==='ready'` 时启用；ready 的硬条件是：本区到货记录 `active===true` **且** 本区 Board 字体加载完成 **且** Canvas 实测成对符号宽度与版次契约一致（A=36/B=60，容差 1.5px）、`document.fonts.check` 通过。禁用按钮的程序化点击也有 onClick 硬闸门兜底。
3. **记录不可查、易丢**：旧版只把 `"P01/A/0"` 复合串写入单个 `shipment` 键。
   → 结构化记录写入 `batch-proof-records-v1`（牌号、版次、区域序号与名称、站码、文案、字形文件、生效记录路径、签认时间、等待 ms、字形请求数、实收字节），并同步维护旧 `shipment` 复合键；页面“签认记录”表与 `window.__BATCH_RECORDS__()` 均可查询；关页重开、浏览器重启后仍恢复三条记录与整批完成态，并按记录中的 `confirmedRecordPath` 重新实绘正确字形。
4. **字宽变化导致站码横向位移**：旧 CSS 的 `--mark-space` 从未赋值，字体替换后符号槽宽度随回退字形变化，推动文案。
   → 符号槽用 CSS 网格首列固定宽度，宽度由随题 `widths-*.json` 字宽表在 40px 字号下插值得到（首帧即 36/60px，并有契约常量兜底）；`scrollbar-gutter: stable` 消除滚动条槽位变化。实测三块牌站码最大横向位移均为 **0 CSS px**（上限 4px）。
5. **传输预算无管控**：旧流程加载两个 full 字体。
   → 只请求三个本区子集，导航至三块签齐字形响应体实收 **55,396 字节（54.10 KiB）**，远低于 **115 KiB** 预算；页面遥测面板与核验报告同时记录请求数与字节。

## 本题新增：窄板 120 牌 · 24px 超宽名单（制版用）

题面场景（复现附件 `fixture.zip` 根目录 case-3 `VITE_SIGN_CASE=3` 的旧“检查窄板”工具正是缺陷样本）：同一串符号在 A 版能装进立柱，换 B 版字形可能超宽；同批 120 张牌重复使用少量符号串而槽宽各异；旧工具在字形未成形时就下结论，且对 120 张牌重复测量 120 次；换版期间还可能把半份结果当成名单。

### 数据与判定（`src/batch120/model.ts`）

- 120 张样牌严格复现附件生成式：第 `i` 张（0-based）牌号 `S001..S120`，区域 `i%3`（0 车站入口 / 1 换乘通道 / 2 服务柜台），符号重复档 `units=i%11+3`（3..13），槽宽 `i%4===0 ? 143 : 90` CSS px。
- 符号串 = 当前版该区首枚 PUA 符号（`U+E100+0x200·area`，即 `U+E100/U+E300/U+E500`）重复 `units` 次；去重后恰为 **3 区域 × 11 档 = 33 种**字符串，却分布在 120 张牌上（87 次重复映射）。
- 比较口径：当前版 `A-full.woff2` / `B-full.woff2`（已从附件纳入 `public/fonts/`）经 FontFace 实际加载、`document.fonts.ready` + 双 rAF 成形、三区码位 `document.fonts.check` 全通过后，以 **24 CSS px** Canvas `measureText` 实测；**`实测宽 > 槽宽` 才列入超宽名单，`===` 恰好等宽按题意可用**（严格大于，不用 `>=`）。
- 随题 `widths-A/B.json` 是字宽**尺寸资料表**（A 表为 A 字形 450/1000em 在 24px 的精确刻度 10.8·档、B 表为 B 字形 750/1000em 的 18·档），引擎每次检查都读取并原样留档（字节/耗时/缓存），但**判定以浏览器实际成形宽度为验收依据**。在本容器 Chromium（134 与 159 两个 headless 构建一致）中，24px 重复串的 canvas 与 DOM 实测为每字整数前进：**A = 11·units、B = 18·units**（如 A 的 13 连 = 143，恰等于 143 槽；B 的 5 连 = 90，恰等于 90 槽；B 的 8 连 = 144 > 143）。

### 工程纪律（`src/batch120/engine.ts` + `src/components/OverwidthBatch.tsx`）

1. **成形闸门**：FontFace `load()` → `document.fonts.add` → `fonts.ready` → 双 rAF → 三码位 `fonts.check` 全过，才进入测量；任何一步失败则本次检查报错并保留上一定稿，绝不凭回退字体出名单。
2. **测量去重与计数**：一次检查只对 33 种去重串各调用一次 `measureText`（引擎计数器与页面级原型 spy 双重核对，**每检查 33 次 ≤ 42 上限**）；120 行结果全部由 33 个宽度映射。A→B→A 中回到 A 会重新实测 33 次（宽度不跨检查复用），但字形/尺寸资料按会话缓存不重复下载。
3. **原子定稿与换版隔离**：120 行全部测量、判定、自洽校验完成后才一次性提交 `lists[edition]` 并写提交日志；换版核验中面板对新版显示锁定态（首次）或“上一定稿 + 复核中”横幅（重查），`[data-ow-list]` 永远只渲染某一版的完整定稿，半份结果在结构上不可发布。定稿同时持久化到 `localStorage["overwidth-list-v1"]`。
4. **可制版产物**：页面提供下载**制版 CSV**（BOM + 120 行，含牌号/版次/区域/档/码位/槽宽/实测宽/判定/超出量）、完整 JSON（含读取留痕与全部行）、牌号 TXT；并展示 41/82 个超宽筹码、等宽边界、读取记录表、JSON 台账、三次定稿日志与 120 行逐牌表（符号列以 Board120 族 24px 实绘）。
5. **路由隔离**：新视图挂在 `#/overwidth`（主台页头有入口链接），与三块牌签认台不共享测量路径，因此窄板计数不会被主台的 40px 字形审计污染；默认 `/` 视图与既有 `scripts/verify.mjs` 场景完全不变（本会话复跑 **40/40 通过**）。

### 规定浏览器协议与实测结论（2026-12-11，本容器实际执行）

`scripts/overwidth-verify.mjs` 用 Playwright + Chromium（默认解析到本机缓存的 Chrome for Testing 159 headless-shell，可用 `VERIFY_EXECUTABLE_PATH` 覆盖）：**720×640 视口、全新 profile 冷开 + 清缓存、CDP `Emulation.setCPUThrottlingRate(4)`、网络 300 KiB/s + 100ms RTT、`serve.py` 对 `/fonts/B-*` 额外 300ms**；顺序为冷开 `#/overwidth` → 点“生成 A 版名单”(A1) → 核验方另建 FontFace 独立复测 A → 切 B 生成 (B1，45ms 轮询记录换版轨迹) → 独立复测 B → 回到 A 重新核验 (A2) → 独立复测 A 并断言 A2≡A1 → 下载 CSV/JSON 校验 → 写报告与名单产物。

最近一次执行（2026-12-11 20:39 UTC，直接运行文档命令 `npm run verify:ow`，最终脚本 + 重新构建的 dist）：**退出码 0，39/39 断言通过**（报告 [`reports/overwidth/OVERWIDTH-REPORT.md`](reports/overwidth/OVERWIDTH-REPORT.md)、机器可读 `reports/overwidth/overwidth-run-report.json`、截图 `reports/overwidth/ow-0{1,2,3}-*.png`）：

| 阶段 | 版次/检查 | 引擎测量 / spy | 上限 | 出名单等待（引擎/点击墙钟） | 字形成形等待 | 独立复测最大宽差 | 超宽数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1 冷开 | A #1 | 33 / 33 | 42 | 471 ms / 563 ms | 351 ms（A-full 52,672 B，实读 200） | 0.000 px | **41** |
| B1 | B #1 | 33 / 33 | 42 | 666 ms / 917 ms | 551 ms（B-full 54,020 B，+300ms 延时+节流，实读 200） | 0.000 px | **82**（90 槽 66 + 143 槽 16） |
| A2 回到 A | A #2 | 33 / 33 | 42 | 14 ms / 319 ms（材料缓存，宽度重测） | 缓存复用 | 0.000 px | **41**（与 A1 集合/宽度完全一致） |

- **A 版超宽 41 张**（全部为 90 槽、`units≥9`）：`S007 S008 S010 S011 S018 S019 S020 S022 S030 S031 S032 S040 S042 S043 S044 S051 S052 S054 S055 S062 S063 S064 S066 S074 S075 S076 S084 S086 S087 S088 S095 S096 S098 S099 S106 S107 S108 S110 S118 S119 S120`。
- **A 版恰好等宽仍可用 2 张**：`S033`、`S077`（均为 area2/area1、units=13、143 槽，实测 143=143）。
- **B 版超宽 82 张**（90 槽 `units≥6` 共 66；143 槽 `units≥8` 共 16，如 S033/S077 在 B 版实测 234/144 均超宽）；**B 版恰好等宽仍可用 8 张**：`S003 S014 S036 S047 S058 S080 S091 S102`（units=5、90 槽，实测 90=90）。
- 换版原子性轨迹：A→B 采样 13 次（13 次处于 busy、且全部为 B 锁定态），**0 违规**——busy 期间 DOM 要么是 A1 完整名单，要么是 B 锁定占位，从未出现 B 半份 id；提交日志恰为 `A#1(41) → B#1(82) → A#2(41)`。网络按阶段归属核验：A1-app 阶段仅 `widths-A.json`/`A-full.woff2` 各 1 次 200 完整响应，B1-app 仅 `widths-B.json`/`B-full.woff2` 各 1 次，A2-app 零网络读取，全程无主台分区字体请求。
- 读取留痕：每阶段记录 `widths-*.json`（A 453 B / B 465 B）与 `*-full.woff2`（52,672 / 54,020 B）的读取方式、字节、耗时与相对时刻；整会话字形/尺寸表网络请求各 1 次（A-full、B-full、widths-A/B），无分区字体、无重复；无页面错误/控制台错误。
- 导出校验：CSV 为 BOM + 1 表头 + 120 行，`S007` 判“超宽”（99>90）、`S033` 判“恰好等宽可用”（143=143）；JSON 导出含 schema 与 120 行/41 超宽。制版名单产物：[`reports/overwidth/overwidth-list-A.csv`](reports/overwidth/overwidth-list-A.csv)、[`overwidth-list-A.json`](reports/overwidth/overwidth-list-A.json)、[`overwidth-list-B.json`](reports/overwidth/overwidth-list-B.json)。

> 说明：等待毫秒随机器负载波动，所有验收断言基于确定性的计数、集合相等、宽度一致与边界条件，不依赖固定耗时。若在没有本机缓存 Chromium 的环境运行，harness 会回退到 Playwright 解析的浏览器；也可用 `VERIFY_EXECUTABLE_PATH` 指定完整 Chromium。

## 技术栈与目录

- React 19.1、TypeScript 5.9（strict）、Vite 6.3、`@vitejs/plugin-react` 4.4
- 验证：Playwright 1.55 + Chromium 140（Headless Shell / 完整 Chromium 均可）
- 复现服务器：Python 3 标准库 `serve.py`（托管 `dist/`，对 `/fonts/B-*` 施加额外 300ms 延时）

```
.
├── index.html                  # 入口 HTML
├── package.json / package-lock.json
├── tsconfig.json / vite.config.ts
├── Dockerfile / docker-compose.yml / .dockerignore
├── serve.py                    # 题给条件静态服务器（B 字形 +300ms）
├── public/
│   ├── delivery/               # A-0 / B-1 / B-2(active:false) / B-2-retry(active:true)
│   ├── widths-A.json widths-B.json   # 字宽尺寸资料表（供校对留档，判定以浏览器实测为准）
│   └── fonts/
│       ├── A-0.woff2 B-1.woff2 B-2.woff2   # 主台三块牌本区子集
│       └── A-full.woff2 B-full.woff2      # 窄板 120 牌 A/B 版完整字形（本题新增）
├── src/
│   ├── main.tsx / App.tsx / styles.css     # App 内含 #/overwidth 哈希路由
│   ├── domain.ts               # 批次定义、版次/区域/牌号契约、记录类型
│   ├── batch120/
│   │   ├── model.ts            # 120 牌数据、33 去重串、等宽判定、CSV/JSON 类型
│   │   └── engine.ts           # 成形闸门、计数测量、读取留痕、原子定稿、window API
│   ├── components/
│   │   ├── OverwidthBatch.tsx  # 窄板超宽名单界面（名单/边界/留痕/日志/120 行表/导出）
│   │   ├── ProofCard.tsx / RecordTable.tsx / TelemetryPanel.tsx
│   ├── hooks/useBatchProof.ts  # 主台单牌核验状态机与签认/复查/重置
│   └── lib/                    # urls / delivery / widths / fontLoader / glyphVerify / records / telemetry
├── scripts/
│   ├── verify.mjs             # 主台 Playwright 端到端核验 harness（题设节流 + 规定顺序）
│   └── overwidth-verify.mjs    # 本题：720×640/4×CPU 冷开 A→B→A，≤42 测量，独立复测与报告
└── reports/
    ├── VERIFICATION.md / verification-report.json / *.png   # 主台核验产物（40/40）
    └── overwidth/              # 本题产物：OVERWIDTH-REPORT.md、run-report.json、名单 CSV/JSON、截图
```

## 本地启动命令

环境已预装 Node 22.14（`/opt/node-22/bin/node`）与 Python 3.12（`/opt/python-3.12/bin/python3`）；npm 与 pip 已配置国内镜像。

```bash
# 1) 安装依赖（含 Playwright 包；浏览器二进制见“验证方式”）
npm install

# 2) 类型检查 + 生产构建（静态发布版输出到 dist/，相对基址可任意子路径托管）
npm run build

# 3a) 按随题条件复现：启动带 B 版字形 300ms 延时的静态服务器
python3 serve.py --port 8765          # 或 npm run serve:fixture
# 打开 http://127.0.0.1:8765/          （三块牌签认台）
# 打开 http://127.0.0.1:8765/#/overwidth （窄板 120 牌超宽名单）

# 3b) 或用 Vite 预览构建产物（无 300ms 服务端延时）
npm run preview                       # http://127.0.0.1:4173/

# 4) 开发模式（热更新）
npm run dev                           # http://127.0.0.1:5173/

# 5) 本题窄板名单的规定浏览器核验（自动 build 可改用 npm run verify:ow:build）
npm run verify:ow                     # 自动在随机端口启动 serve.py，执行 A→B→A 协议并产出 reports/overwidth/
```

手工使用窄板名单：打开 `#/overwidth` → 选择 A/B 版 → 点击“冷开生成 X 版超宽名单”（首次 A 版）；等待状态变为“名单已定稿”后，查看红色超宽筹码与 120 行比对表，用“下载制版 CSV / 完整 JSON / 牌号 TXT”取制版文件。换版时先选另一版再点生成；核验进行中新版名单锁定，不会出现半份结果。

也可以直接把 `dist/` 交给任意静态服务器/CDN 托管（`base: './'`，资源均为相对路径）。

### 一键 Docker / Compose

```bash
docker compose up --build
# 然后打开 http://127.0.0.1:8765/
```

镜像为多阶段构建：`node:22-alpine` 内 `npm ci && npm run build`（构建阶段设置 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`，应用镜像不需要浏览器），运行时 `python:3.12-slim` 仅托管 `dist/` 并运行 `serve.py`（监听 `0.0.0.0:8765`，保留 B 字形 +300ms 延时与健康检查）。本交付容器内无 Docker 守护进程，因此**未在本机实际构建镜像**；等价的运行/验证路径（`npm run build` + `serve.py` + Chromium harness）已实际执行，见下。

## 测试账号

本项目是**纯前端校样台，没有注册、登录、角色或后端鉴权**，因此不存在测试账号/密码，核验与手工操作均无需凭据。签认记录只保存在当前浏览器的 `localStorage`（键 `batch-proof-records-v1` 与兼容键 `shipment`）；点击页头“重置本批”可清空记录并重新核验。

## 验证方式

### 窄板超宽名单核验（本题，已实际执行：39/39 通过，退出码 0）

```bash
npm install            # 已含 playwright 1.55；本容器另缓存了可用的 Chrome for Testing 159 headless-shell
npm run build
npm run verify:ow      # = node scripts/overwidth-verify.mjs，自动启动 serve.py 并执行 A→B→A 协议
# 等价一键：npm run verify:ow:build
# 复用已运行服务器：VERIFY_BASE_URL=http://127.0.0.1:8765 npm run verify:ow
# 指定浏览器：VERIFY_EXECUTABLE_PATH=/path/to/chrome npm run verify:ow
# 指定 Python：PYTHON_BIN=/opt/python-3.12/bin/python3 npm run verify:ow
```

harness 与断言细节、实测名单/计数/等待/读取记录见上文「本题新增：窄板 120 牌 · 24px 超宽名单」与 [`reports/overwidth/OVERWIDTH-REPORT.md`](reports/overwidth/OVERWIDTH-REPORT.md)。它会：冷开全新 profile 的 720×640、4× CPU 降速 Chromium；按 A1→B1→A2 三阶段驱动真实 UI；用页面级 `measureText` spy 按阶段计数（每阶段引擎 33、spy 33，均 ≤42）；每阶段用独立 FontFace 复测 33 个宽度并在 Node 侧重算 120 牌超宽/等宽集合与页面定稿比对；轮询换版 DOM 轨迹验证无半份结果；校验 CSV/JSON 导出与网络读取字节。

### 主台三块牌自动化端到端核验（本会话复跑：40/40 通过，退出码 0）

```bash
npm install
npm run build
npx playwright install chromium     # 首次运行需要；国内可加
                                     # PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
npm run verify                       # 自动在随机端口启动 serve.py 并执行完整场景
```

> 本容器内 Playwright 1.55 默认期望的 Chromium 1187 未缓存，而缓存的 Chrome for Testing 159 headless-shell 可正常驱动；复跑主台时使用：
> `VERIFY_EXECUTABLE_PATH=/home/node/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell PYTHON_BIN=/opt/python-3.12/bin/python3 npm run verify`
> 结果 **40/40 通过**（字形字节仍为 55,396、槽宽 36/60、位移 0、持久化与重启均通过；报告已刷新到 `reports/VERIFICATION.md`）。

`scripts/verify.mjs` 严格按题设条件驱动 **Chromium 140**：

- 视口 **720×640**、全新持久化 profile（空缓存）+ `Network.clearBrowserCache`；
- CDP `Emulation.setCPUThrottlingRate({ rate: 4 })`（**4 倍 CPU 降速**）；
- CDP `Network.emulateNetworkConditions`：下载 **300 KiB/s**（307200 B/s）、往返 **100 ms**；
- 由 `serve.py` 对 `/fonts/B-*` 施加**额外 300ms** 延时；
- P03 首次记录 `B-2.json` 为 `active=false`，复查点击后取 `B-2-retry.json`。

场景顺序与题面完全一致：

1. 导航后等待 P01、P02 正确版次字形实绘（canvas 实测 36/60px）→ 分别点击“签认 P01/P02”；
2. 确认 P03 处于 `incomplete`、签认按钮禁用，程序化点击禁用按钮不产生记录；核对前两条结构化记录的版次/区域/牌号与 `#complete` 的“待签（2/3）”；
3. 点击“复查到货”，等待 P03 经 `B-2-retry.json` 与 `B-2.woff2` 实际成形（实测 60px、码位 `U+E500/U+E505`）；
4. 以 50ms 间隔的页面内几何采样计算每块站码 `[data-station-code]` 从等待首帧到正确出画全过程的最大横向位移，并核对符号槽宽度始终为 36/60px；
5. 签认 P03 → 断言“整批已签齐（3/3）”与 3 条记录；通过 Playwright 网络事件统计导航至签齐的字形请求数与响应体字节；
6. 关闭页面、同一 profile 新开页面，再彻底关闭浏览器并用同一 profile 重启，两次都核对三条记录与完成态。

也可对已运行的服务器复用：`VERIFY_BASE_URL=http://127.0.0.1:8765 npm run verify`（此时 harness 不再自启服务器，但仍会施加全部浏览器节流条件）。若 `python3` 不在 PATH，可用 `PYTHON_BIN=/opt/python-3.12/bin/python3 npm run verify`。

### 最近一次实测结论（2026-12-11 本会话复跑，`VERIFY_EXECUTABLE_PATH=...chromium_headless_shell-1255 ... npm run verify`）

**40/40 断言全部通过，进程退出码 0**（完整明细见 [`reports/VERIFICATION.md`](reports/VERIFICATION.md) 与机器可读的 [`reports/verification-report.json`](reports/verification-report.json)，截图在 `reports/*.png`）：

| 牌号 | 导航→正确出画等待 | 字形请求数 | 实收字形字节 | canvas 实测成对宽 | 站码最大横向位移 |
| --- | --- | --- | --- | --- | --- |
| P01（A/入口/B12） | 1790 ms | 1（`A-0.woff2`） | 18,152 B | 36.0 px（期望 36） | **0 px** |
| P02（B/换乘/C04） | 2005 ms | 1（`B-1.woff2`） | 18,580 B | 60.0 px（期望 60） | **0 px** |
| P03（B/服务柜台/D09，复查后） | 4140 ms（导航起算） | 1（`B-2.woff2`） | 18,664 B | 60.0 px（期望 60） | **0 px** |

- 字形响应体合计 **55,396 字节 = 54.10 KiB ≤ 115 KiB（117,760 B）**；字形请求共 3 次，均为 200、各 1 次，无 full 字体、无重复。
- 等待/缺货态：P01/P02 加载阶段与 P03 `active=false` 期间签认按钮均 `disabled`；对禁用的 P03 按钮执行点击后记录数仍为 2；P01/P02 已签状态不受影响。
- 三块可用时实际字形：卡片计算样式均应用 `Board-A-0 / Board-B-1 / Board-B-2`，`document.fonts.check` 通过，canvas 量宽与版次契约精确一致；高倍裁剪见 `reports/glyph-zoom/P0{1,2,3}-glyph@4x.png`。
- 持久化：关页重开（`reports/06-reopen-page-records.png`）与浏览器同 profile 重启（`reports/07-browser-restart-records.png`）后均查到 `P01/A/0`、`P02/B/1`、`P03/B/2` 三条记录，整批完成态恢复，记录中原始签认时间与等待/字节指标保留。
- 会话期间无未捕获页面错误、无控制台错误。

> 说明：等待毫秒随机器负载与调度略有波动（本批次多次复跑为 1790/2005/4140、1929/2196/4704、2004/2274/4637 ms），所有验收断言均基于阈值与确定性的几何/字节/记录条件，不依赖固定耗时。

### 手工核对路径

1. `npm run build && python3 serve.py --port 8765`，浏览器以 720×640 打开 `http://127.0.0.1:8765/`（DevTools 可设 CPU 4×、网络 300KiB/s + 100ms RTT；服务器已自带 B 字形 300ms 延时）。
2. 观察 P01/P02 先显示“正确 X 版符号已实际画出（成对宽 36.0/60.0px）”，签认二者；P03 显示“本区字形材料尚未到齐（active=false）”且签认按钮禁用。
3. 查看“签认记录”表已有 P01/P02 两条；点击 P03 的“复查到货”，待其状态变 ready 后签认 P03。
4. 页头变为“整批已签齐（3/3）”；刷新/关闭重开页面，三条记录仍在。

## 页面内可观测接口

主台（`/`）：

- `window.__PROOF_TELEMETRY__()`：每牌阶段、等待 ms、字形 URL/请求数/`encodedBodySize` 字节、实测宽度、各时间点。
- `window.__BATCH_RECORDS__()`：从 localStorage 读取结构化签认记录数组。
- DOM 钩子：`article[data-proof="P0x"][data-state][data-signed]`、`[data-sign="P0x"]`、`[data-retry="P0x"]`、`[data-station-code]`、`[data-mark-slot]`、`#complete`、`#receipts`、`#record-table tr[data-record-id]`、`#telemetry-table`。

窄板名单（`/#/overwidth`）：

- `window.__OVERWIDTH_BATCH__.run('A'|'B')`：执行一次完整检查并原子定稿，返回 `ListArtifact`（含 120 行、`overIds`、`equalUsableIds`、`measurementCalls`、`reads`、`waitMs`、`widths`、条件）。
- `window.__OVERWIDTH_BATCH__.getState()`：快照 `{ selectedEdition, runs, lists:{A,B}, commits, lastReads }`；`getList(ed)`；`exportCsv(ed)` / `exportPlateText(ed)`；`model` 给出 120/33/42。
- DOM 钩子：`[data-overwidth-app]`、`[data-ow-edition="A|B"]`、`[data-ow-run][data-edition]`、`[data-ow-status][data-phase]`、`[data-ow-stat="measure-count|wait-ms"]`、`[data-ow-plate][data-edition][data-phase][data-committed-at]`、`[data-ow-list][data-list-edition]`、`[data-ow-over-id]`、`[data-ow-equal-id]`、`[data-ow-locked]`、`[data-ow-recheck]`、`[data-ow-ledger]`、`[data-ow-reads]`、`[data-ow-commits]`、`[data-ow-rows] tr[data-ow-row][data-over][data-equal]`、`[data-ow-export-csv|json|txt]`。
- 自动化核验在文档起点注入 `window.__OW_SPY__`（包装 `CanvasRenderingContext2D.prototype.measureText`，按 `window.__OW_SPY_PHASE__` 标记 A1-app/B1-app/A2-app/audit-* 计数）与 `window.__OW_RUN_CONDITIONS__`（CDP 条件留档）。

## 故障排查

- **Playwright 启动失败/缺系统库**：执行 `npx playwright install chromium`，必要时 `npx playwright install-deps chromium`（需 root）。本容器内 Playwright 默认解析到的 Chromium Headless Shell 可直接运行；若要强制完整 Chromium，可设 `VERIFY_EXECUTABLE_PATH=/home/node/.cache/ms-playwright/chromium-1187/chrome-linux/chrome`（注：本容器中该完整构建的 crashpad 启动异常，故 harness 默认使用 Headless Shell，二者同为 Chromium 140，CDP 节流/截图/字体行为一致）。
- **`serve.py` 提示找不到 dist**：先执行 `npm run build`。
- **端口 8765 被占用**：`python3 serve.py --port <其他端口>`，或 `VERIFY_BASE_URL` 指向已有服务。
- **字体在本机显示为方块**：安装中文字体（本容器已有文泉驿正黑 `fonts-wqy-zenhei`）与覆盖阿拉伯文的字体（DejaVu）；站码与中阿文案使用系统字体栈，不依赖 Board 字体，到货前后始终完整可读。
