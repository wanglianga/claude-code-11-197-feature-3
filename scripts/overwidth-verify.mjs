// 窄板 120 牌「24px 超宽名单」端到端核验 harness（Playwright + Chromium）。
//
// 严格执行题面协议：
//   - 720×640 视口、全新 profile 冷开（空缓存）、CDP CPU 4× 降速；
//   - CDP 网络节流 300 KiB/s 下载 / 100ms RTT；serve.py 对 /fonts/B-* 额外 +300ms；
//   - 顺序：冷开页面 → 点击生成 A 版名单（A1）→ 独立浏览器复测 A；
//           切 B → 生成 B 版名单（B1，观察换版半份结果不可发布）→ 独立复测 B；
//           回到 A → 重新核验（A2）→ 独立复测 A，并断言 A2 与冷开 A1 完全一致；
//   - 每次检查本批引擎实际发起的 Canvas measureText 必须恰为 33（33 种去重串），
//     且 <= 42；页面级 spy 按阶段独立计数交叉核对；
//   - 名单逐行与核验方独立 FontFace + measureText 复测宽度、以及 120 牌各自槽宽，
//     在 Node 侧重算超宽/等宽集合，要求与页面定稿完全一致；
//   - 记录各次字形/尺寸资料读取（URL/字节/耗时/缓存）、测量次数、出名单等待；
//   - 导出 CSV/JSON 并保存名单产物、截图与 Markdown 报告。
//
// 用法：
//   npm run verify:ow:build        # 先 build 再运行（推荐）
//   node scripts/overwidth-verify.mjs
//   VERIFY_BASE_URL=http://127.0.0.1:8765 node scripts/overwidth-verify.mjs
//   VERIFY_EXECUTABLE_PATH=/path/to/chrome node scripts/overwidth-verify.mjs

import { chromium } from 'playwright';
import { spawn, spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_DIR = join(ROOT, 'reports', 'overwidth');
const PROFILE_DIR = join(ROOT, '.verify-overwidth-profile');
const PYTHON_BIN = process.env.PYTHON_BIN || (existsSync('/opt/python-3.12/bin/python3') ? '/opt/python-3.12/bin/python3' : 'python3');
const PLAYWRIGHT_VERSION = JSON.parse(readFileSync(join(ROOT, 'node_modules/playwright/package.json'), 'utf8')).version;

function resolveExecutablePath() {
  if (process.env.VERIFY_EXECUTABLE_PATH) return process.env.VERIFY_EXECUTABLE_PATH;
  const bundled = chromium.executablePath();
  if (bundled && existsSync(bundled)) return bundled;
  const candidates = [
    '/home/node/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
    '/home/node/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell',
    '/home/node/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  ];
  return candidates.find((p) => existsSync(p)) || undefined;
}
const EXECUTABLE_PATH = resolveExecutablePath();

const CFG = {
  viewport: { width: 720, height: 640 },
  deviceScaleFactor: 1,
  cpuRate: 4,
  downloadThroughputBytesPerSec: 300 * 1024,
  uploadThroughputBytesPerSec: 300 * 1024,
  rttMs: 100,
  bFontExtraDelayMs: 300,
  maxMeasurements: 42,
  uniqueStrings: 33,
  cardCount: 120,
  expectedOverCount: { A: 41, B: 82 },
  expectedEqualIds: {
    A: ['S033', 'S077'], // 浏览器 24px 成形 A 首符前进 11px × 13 = 143，恰等于 143 槽
    B: ['S003', 'S014', 'S036', 'S047', 'S058', 'S080', 'S091', 'S102'], // 18 × 5 = 90 = 90 槽
  },
  fonts: {
    A: { file: 'A-full.woff2', bytes: 52672, family: 'Board120-A' },
    B: { file: 'B-full.woff2', bytes: 54020, family: 'Board120-B' },
  },
  tables: {
    A: { file: 'widths-A.json', bytes: statSync(join(ROOT, 'public', 'widths-A.json')).size },
    B: { file: 'widths-B.json', bytes: statSync(join(ROOT, 'public', 'widths-B.json')).size },
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
    server.on('error', reject);
  });
}

// 与 src/batch120/model.ts 完全一致的题给 120 牌生成式（Node 侧重算验收）
const CARDS = Array.from({ length: CFG.cardCount }, (_, i) => ({
  id: `S${String(i + 1).padStart(3, '0')}`,
  index: i,
  area: i % 3,
  units: (i % 11) + 3,
  slotWidth: i % 4 === 0 ? 143 : 90,
}));
const UNIQUE_KEYS = [];
for (let area = 0; area < 3; area += 1) {
  for (let units = 3; units <= 13; units += 1) {
    UNIQUE_KEYS.push({ key: `${area}-${units}`, area, units, text: String.fromCharCode(0xe100 + 0x200 * area).repeat(units) });
  }
}
const UNIQUE_TEXT_SET = new Set(UNIQUE_KEYS.map((u) => u.text));

// 文档起点注入：测量 spy（按阶段打标计数）+ 题设 CDP 条件供页面产物留档
const INIT_SCRIPT = `
(() => {
  window.__OW_RUN_CONDITIONS__ = ${JSON.stringify({
    cpuRate: CFG.cpuRate,
    downloadKiBps: 300,
    rttMs: CFG.rttMs,
    bFontExtraDelayMs: CFG.bFontExtraDelayMs,
  })};
  window.__OW_SPY__ = { calls: [], seq: 0 };
  window.__OW_SPY_PHASE__ = 'boot';
  const proto = CanvasRenderingContext2D.prototype;
  const orig = proto.measureText;
  proto.measureText = function (text) {
    const r = orig.call(this, text);
    try {
      window.__OW_SPY__.calls.push({
        n: ++window.__OW_SPY__.seq,
        phase: window.__OW_SPY_PHASE__ || 'unknown',
        text: String(text),
        font: this && this.font ? String(this.font) : '',
        width: r && typeof r.width === 'number' ? r.width : null,
      });
    } catch (e) { /* spy 永不影响被测代码 */ }
    return r;
  };
})();
`;

const checkResults = [];
function check(name, pass, detail = '') {
  checkResults.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  const tag = pass ? 'PASS' : 'FAIL';
  console.log(`[${tag}] ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
  if (!pass) throw new Error(`断言失败：${name} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

async function applyEmulation(cdp) {
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CFG.cpuRate });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: CFG.rttMs,
    downloadThroughput: CFG.downloadThroughputBytesPerSec,
    uploadThroughput: CFG.uploadThroughputBytesPerSec,
  });
}

function attachTraffic(page, phaseOf) {
  // 聚合 Map：url -> { count, phases: { 阶段标签: 次数 } }
  const requests = new Map();
  const requestEvents = [];
  const responses = [];
  const bodyJobs = [];
  const interesting = (u) => /\/fonts\/[^/]+\.woff2(\?|$)/.test(u) || /\/widths-[AB]\.json(\?|$)/.test(u);
  page.on('request', (req) => {
    const u = req.url();
    if (!interesting(u)) return;
    const phase = phaseOf?.() || 'unknown';
    const cur = requests.get(u) || { count: 0, phases: {} };
    cur.count += 1;
    cur.phases[phase] = (cur.phases[phase] || 0) + 1;
    requests.set(u, cur);
    requestEvents.push({ url: u, phase });
  });
  page.on('response', (res) => {
    const u = res.url();
    if (!interesting(u)) return;
    const job = res
      .body()
      .then((buf) => responses.push({ url: u, status: res.status(), bytes: buf.length }))
      .catch((err) => responses.push({ url: u, status: res.status(), bytes: 0, error: String(err) }));
    bodyJobs.push(job);
  });
  return {
    requests,
    requestEvents,
    responses,
    async settle() {
      await Promise.allSettled(bodyJobs);
    },
  };
}

async function setSpyPhase(page, phase) {
  await page.evaluate((p) => {
    window.__OW_SPY_PHASE__ = p;
  }, phase);
}

async function spyCallsFor(page, phase) {
  return page.evaluate((p) => (window.__OW_SPY__?.calls || []).filter((c) => c.phase === p), phase);
}

// 核验方独立复测：另建 FontFace 族、独立 canvas，量 33 个去重串
async function independentAudit(page, baseUrl, edition, family) {
  return page.evaluate(
    async (arg) => {
      const { edition: ed, family: fam, url } = arg;
      const face = new FontFace(fam, `url("${url}")`);
      await face.load();
      document.fonts.add(face);
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const chars = [0, 1, 2].map((a) => String.fromCharCode(0xe100 + 0x200 * a));
      const coverage = chars.map((ch) => {
        try {
          return document.fonts.check(`24px "${fam}"`, ch);
        } catch {
          return false;
        }
      });
      const ctx = document.createElement('canvas').getContext('2d');
      const widths = {};
      const raw = {};
      for (let area = 0; area < 3; area += 1) {
        for (let units = 3; units <= 13; units += 1) {
          const text = chars[area].repeat(units);
          ctx.font = `24px "${fam}"`;
          const w = ctx.measureText(text).width;
          const key = `${area}-${units}`;
          raw[key] = w;
          widths[key] = Math.round(w * 1000) / 1000;
        }
      }
      return { edition: ed, family: fam, fontStatus: face.status, coverage, widths, raw };
    },
    { edition, family, url: `${baseUrl}/fonts/${CFG.fonts[edition].file}` },
  );
}

// 用独立复测宽度在 Node 侧重算名单
function recomputeLists(auditWidths) {
  const rows = CARDS.map((c) => {
    const w = auditWidths[`${c.area}-${c.units}`];
    const widthPx = Math.round(w * 1000) / 1000;
    const over = widthPx > c.slotWidth;
    const equal = widthPx === c.slotWidth;
    return { ...c, widthPx, over, equal };
  });
  return {
    rows,
    overIds: rows.filter((r) => r.over).map((r) => r.id),
    equalIds: rows.filter((r) => r.equal).map((r) => r.id),
  };
}

async function readPlateSample(page, edition) {
  return page.evaluate((ed) => {
    const plate = document.querySelector('[data-ow-plate]');
    const listEl = document.querySelector('[data-ow-list]');
    const s = window.__OVERWIDTH_BATCH__?.getState();
    const run = s?.runs?.[ed];
    return {
      phase: run?.phase || null,
      plateEdition: plate?.getAttribute('data-edition') || null,
      platePhase: plate?.getAttribute('data-phase') || null,
      committedAt: plate?.getAttribute('data-committed-at') || '',
      listEdition: listEl?.getAttribute('data-list-edition') || '',
      ids: [...document.querySelectorAll('[data-ow-over-id]')].map((n) => n.textContent.trim()),
      locked: !!document.querySelector('[data-ow-locked]'),
      recheck: !!document.querySelector('[data-ow-recheck]'),
      error: document.querySelector('[data-ow-error]')?.textContent?.trim() || null,
    };
  }, edition);
}

async function traceSwitch(page, edition, timeoutMs = 120000) {
  const samples = [];
  const t0 = Date.now();
  for (;;) {
    const s = await readPlateSample(page, edition);
    samples.push({ tMs: Date.now() - t0, ...s });
    const apiPhase = await page.evaluate((ed) => window.__OVERWIDTH_BATCH__?.getState()?.runs?.[ed]?.phase || null, edition);
    if (apiPhase === 'ready') break;
    if (Date.now() - t0 > timeoutMs) throw new Error(`切换到 ${edition} 后等待 ready 超时`);
    await sleep(45);
  }
  return samples;
}

function assertAtomicTrace(trace, targetEdition, previousEdition, previousOverIds) {
  const busyPhases = new Set(['reading-materials', 'shaping-glyphs', 'measuring', 'committing']);
  let violations = 0;
  let busySamples = 0;
  let lockedSamples = 0;
  let recheckSamples = 0;
  for (const s of trace) {
    if (busyPhases.has(s.phase)) {
      busySamples += 1;
      if (s.locked) lockedSamples += 1;
      if (s.recheck) recheckSamples += 1;
      // 换版进行中：页面上若已有超宽牌号，只能是【上一定稿版】的完整名单；
      // 目标版的名单容器不得在 busy 阶段携带目标版标识或任何目标版半份 id。
      if (s.ids.length > 0) {
        if (s.listEdition !== previousEdition) {
          violations += 1;
        }
        if (JSON.stringify(s.ids) !== JSON.stringify(previousOverIds)) {
          violations += 1;
        }
      } else if (s.listEdition === targetEdition) {
        violations += 1;
      }
      if (s.plateEdition !== targetEdition) {
        // 面板选择器已切到目标版，plate 的 data-edition 应立即是目标版
        violations += 1;
      }
    }
  }
  check(
    `换版 ${previousEdition}→${targetEdition} 期间 DOM 只呈现上一定稿完整名单或锁定态，无半份结果（采样 ${trace.length}，busy ${busySamples}，锁定 ${lockedSamples}，复核横幅 ${recheckSamples}，违规 ${violations}）`,
    violations === 0,
    { samples: trace.length, busySamples, lockedSamples, recheckSamples, violations },
  );
  return { samples: trace.length, busySamples, lockedSamples, recheckSamples, violations };
}

function renderMarkdown(report) {
  const L = [];
  L.push('# 窄板 120 牌 · 24px 超宽名单 浏览器核验报告');
  L.push('');
  L.push(`- 生成时间：${report.generatedAt}`);
  L.push(`- 结论：**${report.ok ? 'ALL CHECKS PASSED' : 'HAS FAILURES'}**（断言 ${report.checks.filter((c) => c.pass).length}/${report.checks.length} 通过）`);
  L.push(`- 浏览器：${report.environment.browser}`);
  L.push(`- 可执行文件：\`${report.environment.executablePath}\``);
  L.push(`- Node：${report.environment.node}；Playwright：${report.environment.playwright}`);
  L.push('');
  L.push('## 题设条件与执行顺序');
  L.push('');
  L.push(`- 视口 ${CFG.viewport.width}×${CFG.viewport.height} CSS px，deviceScaleFactor=${CFG.deviceScaleFactor}，全新 profile 冷开 + clearBrowserCache`);
  L.push(`- CDP CPU 降速 **${CFG.cpuRate}×**；网络下载 ${CFG.downloadThroughputBytesPerSec / 1024} KiB/s、往返 ${CFG.rttMs} ms`);
  L.push(`- serve.py 对 \`/fonts/B-*\` 额外延时 ${CFG.bFontExtraDelayMs} ms；服务器 ${report.server.baseUrl}（自启=${report.server.spawned}）`);
  L.push('- 顺序：冷开 A → 点击生成 A1 名单 → 独立复测 A → 切 B 生成 B1（原子切换观察）→ 独立复测 B → 回到 A 重新核验 A2 → 独立复测 A 并比对 A1=A2 → 导出 CSV/JSON');
  L.push('- 测量计数口径：页面内 Canvas `measureText` 调用经原型 wrapper 按阶段打标；引擎每次检查只对 33 种去重符号串各测 1 次，120 牌映射复用；上限 42 次/检查。');
  L.push('');
  L.push('## 断言结果');
  L.push('');
  L.push('| # | 检查 | 结果 | 细节 |');
  L.push('| --- | --- | --- | --- |');
  report.checks.forEach((c, i) => {
    L.push(`| ${i + 1} | ${c.name} | ${c.pass ? '✅' : '❌'} | ${String(c.detail || '').replace(/\|/g, '\\|').slice(0, 260)} |`);
  });
  L.push('');
  L.push('## 各检查测量次数与等待');
  L.push('');
  L.push('| 阶段 | 版次/第几次 | 引擎计数 | spy 计数 | 上限 | 去重串 | 出名单等待(引擎) | 点击→定稿墙钟 | 字形成形等待 | 预算 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const p of report.phases) {
    L.push(`| ${p.label} | ${p.edition}#${p.runIndex} | ${p.engineCalls} | ${p.spyCalls} | ${CFG.maxMeasurements} | ${CFG.uniqueStrings} | ${p.waitMs} ms | ${p.clickWallMs} ms | ${p.fontReadyWaitMs} ms | ${p.budgetPass ? '✅' : '❌'} |`);
  }
  L.push('');
  L.push('## 各次字形 / 尺寸资料读取留痕');
  L.push('');
  L.push('| 阶段 | 类型 | 文件 | 版次 | 读取方式 | 字节 | 耗时 ms | 相对检查 ms | 说明 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const p of report.phases) {
    for (const r of p.reads) {
      L.push(`| ${p.label} | ${r.kind === 'glyph-font' ? '字形' : '尺寸表'} | \`${r.file}\` | ${r.edition} | ${r.cached ? '缓存复用' : '实际网络读取'} | ${r.bytes ?? '—'} | ${r.durationMs ?? '—'} | ${r.atMs} | ${String(r.detail).replace(/\|/g, '\\|').slice(0, 120)} |`);
    }
  }
  L.push('');
  L.push('## 网络资源（核验会话）');
  L.push('');
  L.push('> 阶段标签中 `*-app` 为被测引擎检查发起；`audit-*` 为核验方独立复测另建 FontFace 的加载（可能命中缓存或 304 复验，不计入本批测量次数）。');
  L.push('');
  L.push('| URL | 请求次数（按阶段） | 响应体字节合计 | 状态 |');
  L.push('| --- | --- | --- | --- |');
  for (const r of report.traffic.rows) {
    const phaseText = Object.entries(r.phases || {}).map(([p, n]) => `${p}×${n}`).join('<br>');
    L.push(`| \`${r.url.replace(report.server.baseUrl, '')}\` | ${r.requestCount}（${phaseText}） | ${r.bytes} | ${(r.statuses || [r.status]).join('/')} |`);
  }
  L.push('');
  L.push('## 独立浏览器复测与名单一致性');
  L.push('');
  L.push('| 阶段 | 复测族 | 码位覆盖 | 最大宽度差 px | Node 重算超宽数 | 页面定稿超宽数 | 集合一致 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const p of report.phases) {
    L.push(`| ${p.label} | ${p.auditFamily} | ${p.auditCoverage.every(Boolean) ? '✅ 3/3' : '❌ ' + JSON.stringify(p.auditCoverage)} | ${p.maxWidthDiff} | ${p.recomputedOverCount} | ${p.overCount} | ${p.listMatch ? '✅' : '❌'} |`);
  }
  L.push('');
  L.push('## 原子换版轨迹');
  L.push('');
  for (const t of report.switchTraces) {
    L.push(`- ${t.label}：采样 ${t.samples}（busy ${t.busySamples}，锁定态 ${t.lockedSamples}，复核横幅 ${t.recheckSamples}），违规 ${t.violations} —— ${t.violations === 0 ? '✅ 半份结果未发布' : '❌'}`);
  }
  L.push('');
  L.push('## 最终制版名单（回到 A 后的 A2 定稿；与冷开 A1 完全一致）');
  L.push('');
  const fA = report.finalA || { overIds: [], equalIds: [], overRows: [] };
  const fB = report.finalB || { overIds: [], equalIds: [], overRows: [] };
  L.push(`- **A 版超宽 ${fA.overIds.length} 张**：${fA.overIds.join(' ')}`);
  L.push(`- A 版恰好等宽仍可用：${fA.equalIds.join(' ')}（浏览器 24px 成形 A 首符前进 11px × 13 = 143 = 143 槽）`);
  L.push(`- **B 版超宽 ${fB.overIds.length} 张**：${fB.overIds.join(' ')}`);
  L.push(`- B 版恰好等宽仍可用：${fB.equalIds.join(' ')}（18 × 5 = 90 = 90 槽）`);
  L.push('');
  L.push('### A 版超宽逐牌');
  L.push('');
  L.push('| 牌号 | 区域 | 重复档 | 码位 | 实测 px | 槽 px | 超出 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of fA.overRows) L.push(`| ${r.id} | ${r.areaName} | ${r.units} | ${r.codepoint} | ${r.measuredWidthPx} | ${r.slotWidth} | ${r.excessPx} |`);
  L.push('');
  L.push('### B 版超宽逐牌');
  L.push('');
  L.push('| 牌号 | 区域 | 重复档 | 码位 | 实测 px | 槽 px | 超出 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of fB.overRows) L.push(`| ${r.id} | ${r.areaName} | ${r.units} | ${r.codepoint} | ${r.measuredWidthPx} | ${r.slotWidth} | ${r.excessPx} |`);
  L.push('');
  L.push('## 产物与截图');
  L.push('');
  for (const s of report.screenshots) L.push(`- [${s.name}](${s.file})`);
  for (const d of report.downloads) L.push(`- 导出：\`${d.path}\`（${d.bytes} 字节）`);
  L.push('- 机器可读报告：`reports/overwidth/overwidth-run-report.json`');
  L.push('- 制版名单：`reports/overwidth/overwidth-list-A.json` / `overwidth-list-B.json` / `overwidth-list-A.csv`');
  L.push('');
  L.push('## 复现命令');
  L.push('');
  L.push('```bash');
  L.push('npm ci');
  L.push('npm run build');
  L.push('npm run verify:ow        # 自动启动 serve.py（B 字形 +300ms）并执行 A→B→A 协议');
  L.push('# 或：npm run verify:ow:build');
  L.push('```');
  L.push('');
  return L.join('\n');
}

async function ensureDistBuild() {
  if (existsSync(join(ROOT, 'dist', 'index.html'))) return;
  console.log('[build] 未发现 dist/，先执行 npm run build …');
  const npmBin = process.env.NPM_BIN || 'npm';
  const r = spawnSync(npmBin, ['run', 'build'], { cwd: ROOT, stdio: 'inherit', env: process.env });
  if (r.status !== 0) throw new Error('npm run build 失败，无法继续核验');
}

async function main() {
  mkdirSync(REPORT_DIR, { recursive: true });
  rmSync(PROFILE_DIR, { recursive: true, force: true });
  await ensureDistBuild();

  const screenshots = [];
  const screenshot = async (page, name) => {
    const file = join(REPORT_DIR, `${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    screenshots.push({ name, file: `reports/overwidth/${name}.png` });
    console.log(`[shot] reports/overwidth/${name}.png`);
  };

  const baseUrl = process.env.VERIFY_BASE_URL?.replace(/\/$/, '') || null;
  let serverProc = null;
  let actualBase = baseUrl;
  const serverLog = [];
  let logStream = null;
  if (!baseUrl) {
    const port = await getFreePort();
    logStream = createWriteStream(join(REPORT_DIR, 'server.log'));
    serverProc = spawn(PYTHON_BIN, ['serve.py', '--port', String(port)], {
      cwd: ROOT,
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => {
      serverLog.push(d.toString());
      logStream.write(d);
    });
    serverProc.stderr.on('data', (d) => {
      serverLog.push(d.toString());
      logStream.write(d);
    });
    actualBase = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20000;
    for (;;) {
      try {
        const res = await fetch(`${actualBase}/`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) break;
      } catch {
        if (Date.now() > deadline) throw new Error('serve.py 启动超时：\n' + serverLog.join(''));
        await sleep(200);
      }
    }
    console.log(`[server] ${actualBase} (${PYTHON_BIN} serve.py, B-font +${CFG.bFontExtraDelayMs}ms)`);
  } else {
    console.log(`[server] 复用外部服务器 ${actualBase}`);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    ok: false,
    task: 'feature-3 narrow-board over-width list (24px, A→B→A)',
    conditions: CFG,
    server: { baseUrl: actualBase, spawned: !!serverProc, pythonBin: PYTHON_BIN, executablePath: EXECUTABLE_PATH || undefined },
    environment: { node: process.version, playwright: PLAYWRIGHT_VERSION, executablePath: EXECUTABLE_PATH || undefined, browser: null, ua: null, platform: process.platform },
    checks: checkResults,
    phases: [],
    switchTraces: [],
    traffic: { rows: [], totalBytes: 0 },
    downloads: [],
    screenshots,
    consoleErrors: [],
    pageErrors: [],
    failures: [],
    finalA: null,
    finalB: null,
  };

  let context = null;
  let page = null;
  let netPhase = 'boot';
  const phaseArtifacts = {};

  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: true,
      acceptDownloads: true,
      ...(EXECUTABLE_PATH ? { executablePath: EXECUTABLE_PATH } : {}),
      viewport: CFG.viewport,
      deviceScaleFactor: CFG.deviceScaleFactor,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-setuid-sandbox'],
    });
    context.on('page', (p) => p.on('pageerror', (e) => report.pageErrors.push(String(e))));
    await context.addInitScript(INIT_SCRIPT);

    page = context.pages()[0] || (await context.newPage());
    page.on('pageerror', (e) => report.pageErrors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') report.consoleErrors.push(m.text());
    });

    const cdp = await context.newCDPSession(page);
    await applyEmulation(cdp);
    await cdp.send('Network.clearBrowserCache').catch(() => {});

    const traffic = attachTraffic(page, () => netPhase);
    const markPhase = async (label) => {
      netPhase = label;
      await setSpyPhase(page, label);
    };

    const ua = await page.evaluate(() => navigator.userAgent);
    const chromeVersion = ua.match(/(?:HeadlessChrome|Chrome)\/([\d.]+)/)?.[1] || 'unknown';
    report.environment.ua = ua;
    report.environment.browser = `Chromium ${chromeVersion} (${ua.includes('HeadlessChrome') ? 'headless-shell' : 'full'})`;
    console.log(`[browser] ${report.environment.browser} | ${EXECUTABLE_PATH || chromium.executablePath()}`);

    // ---- 冷开 A 版页面（默认选中 A，名单需点击生成，测量计数按阶段隔离） ----
    const navStart = Date.now();
    await page.goto(`${actualBase}/#/overwidth`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    console.log(`[nav] /#/overwidth domcontentloaded after ${Date.now() - navStart}ms`);
    await page.waitForSelector('[data-overwidth-app="true"]', { timeout: 30000 });
    await page.waitForFunction(() => !!window.__OVERWIDTH_BATCH__?.getState, null, { timeout: 15000 });

    // ===== 阶段 A1：冷开后生成 A 版名单 =====
    await page.click('[data-ow-edition="A"]');
    await page.waitForFunction(() => document.querySelector('[data-ow-run]')?.getAttribute('data-edition') === 'A', null, { timeout: 5000 });
    const a1Wall = await (async () => {
      await markPhase('A1-app');
      const t0 = Date.now();
      await page.click('[data-ow-run][data-edition="A"]');
      await page.waitForFunction(
        () => window.__OVERWIDTH_BATCH__?.getState()?.runs?.A?.phase === 'ready' && !!window.__OVERWIDTH_BATCH__?.getState()?.lists?.A,
        null,
        { timeout: 120000 },
      );
      return Date.now() - t0;
    })();
    console.log(`[A1] 定稿，点击→定稿墙钟 ${a1Wall}ms`);

    const a1State = await page.evaluate(() => window.__OVERWIDTH_BATCH__.getState());
    const a1 = a1State.lists.A;
    phaseArtifacts.A1 = a1;
    const a1Spy = await spyCallsFor(page, 'A1-app');
    check('A1 页面定稿为 A 版、24px、120 牌、33 去重串',
      a1 && a1.edition === 'A' && a1.fontSizePx === 24 && a1.cardCount === 120 && a1.uniqueStringCount === 33 && a1.runIndex === 1,
      { edition: a1?.edition, fontSize: a1?.fontSizePx, runIndex: a1?.runIndex });
    check(`A1 引擎实际测量 ${a1.measurementCalls} 次 = 33 且 ≤ ${CFG.maxMeasurements}`,
      a1.measurementCalls === CFG.uniqueStrings && a1.measurementCalls <= CFG.maxMeasurements,
      { engineCalls: a1.measurementCalls });
    check(`A1 页面级 spy 计数 ${a1Spy.length} 与引擎一致且 ≤ ${CFG.maxMeasurements}，全部为 24px Board120-A 且文本去重`,
      a1Spy.length === a1.measurementCalls && a1Spy.length <= CFG.maxMeasurements
        && new Set(a1Spy.map((c) => c.text)).size === CFG.uniqueStrings
        && a1Spy.every((c) => c.font.includes('24px') && c.font.includes('Board120-A')),
      { spyCalls: a1Spy.length, uniqueTexts: new Set(a1Spy.map((c) => c.text)).size, fonts: [...new Set(a1Spy.map((c) => c.font))].slice(0, 3) });

    // 读取留痕 A1
    const a1Reads = a1.reads;
    const a1FontRead = a1Reads.find((r) => r.kind === 'glyph-font');
    const a1TableRead = a1Reads.find((r) => r.kind === 'width-table');
    check('A1 记录了 widths-A.json 尺寸资料读取且字节与附件一致、非缓存',
      a1TableRead && a1TableRead.status === 'ok' && a1TableRead.bytes === CFG.tables.A.bytes && a1TableRead.cached === false,
      a1TableRead);
    check('A1 记录了 A-full.woff2 字形读取且字节与附件一致（52672）、非缓存、码位覆盖通过',
      a1FontRead && a1FontRead.bytes === CFG.fonts.A.bytes && a1FontRead.cached === false && a1FontRead.detail.includes('fonts.check 全通过'),
      a1FontRead);
    check('A1 出名单等待已记录且为正', a1.waitMs > 0, { waitMs: a1.waitMs, fontReadyWaitMs: a1.fontReadyWaitMs });

    // A1 独立复测
    await markPhase('audit-A1');
    const auditA1 = await independentAudit(page, actualBase, 'A', 'Audit-A1');
    const a1AuditSpy = await spyCallsFor(page, 'audit-A1');
    check('A1 独立复测字体加载成功且三区 PUA 码位全覆盖', auditA1.fontStatus === 'loaded' && auditA1.coverage.every(Boolean) && a1AuditSpy.length === 33,
      { status: auditA1.fontStatus, coverage: auditA1.coverage, auditCalls: a1AuditSpy.length });
    const a1MaxDiff = Math.max(...UNIQUE_KEYS.map((u) => Math.abs(a1.widths[u.key] - auditA1.widths[u.key])));
    const a1Recompute = recomputeLists(auditA1.widths);
    check(`A1 名单 33 个宽度与独立复测逐键一致（最大差 ${a1MaxDiff.toFixed(3)}px）`, a1MaxDiff <= 0.01, { maxDiff: a1MaxDiff });
    check('A1 超宽集合与独立复测+槽宽 Node 重算完全一致',
      JSON.stringify(a1.overIds) === JSON.stringify(a1Recompute.overIds) && a1.overIds.length === CFG.expectedOverCount.A,
      { page: a1.overIds.length, recomputed: a1Recompute.overIds.length });
    check('A1 恰好等宽边界 S033/S077（143=143）判为可用且不在超宽名单',
      JSON.stringify(a1.equalUsableIds.sort()) === JSON.stringify([...CFG.expectedEqualIds.A].sort())
        && CFG.expectedEqualIds.A.every((id) => !a1.overIds.includes(id)),
      { equal: a1.equalUsableIds });
    check('A1 逐行 120 行且每行判定与槽宽/宽度自洽',
      a1.rows.length === 120 && a1.rows.every((r) => (r.over ? r.measuredWidthPx > r.slotWidth : r.measuredWidthPx <= r.slotWidth)),
      { rows: a1.rows.length });
    report.phases.push({
      label: 'A1', edition: 'A', runIndex: a1.runIndex, engineCalls: a1.measurementCalls, spyCalls: a1Spy.length,
      waitMs: a1.waitMs, clickWallMs: a1Wall, fontReadyWaitMs: a1.fontReadyWaitMs, budgetPass: a1.budgetPass,
      reads: a1Reads, auditFamily: auditA1.family, auditCoverage: auditA1.coverage, maxWidthDiff: Math.round(a1MaxDiff * 1000) / 1000,
      recomputedOverCount: a1Recompute.overIds.length, overCount: a1.summary.overCount, listMatch: JSON.stringify(a1.overIds) === JSON.stringify(a1Recompute.overIds),
      spyCallsDetail: a1Spy, auditCallsDetail: a1AuditSpy, auditWidths: auditA1.widths,
    });
    await screenshot(page, 'ow-01-A-list-cold');

    // ===== 阶段 B1：切 B 并观察原子换版 =====
    await page.click('[data-ow-edition="B"]');
    await page.waitForFunction(() => document.querySelector('[data-ow-run]')?.getAttribute('data-edition') === 'B', null, { timeout: 5000 });
    const b1Wall = await (async () => {
      await markPhase('B1-app');
      const t0 = Date.now();
      await page.click('[data-ow-run][data-edition="B"]');
      const trace = await traceSwitch(page, 'B');
      report.switchTraces.push({ label: 'A→B 换版原子性', ...assertAtomicTrace(trace, 'B', 'A', a1.overIds), trace });
      return { wallMs: Date.now() - t0, trace };
    })();
    // 上面的 IIFE 返回对象；修正：重新取 wall（trace 已在内部完成）
    const b1WallMs = b1Wall.wallMs;
    const b1State = await page.evaluate(() => window.__OVERWIDTH_BATCH__.getState());
    const b1 = b1State.lists.B;
    phaseArtifacts.B1 = b1;
    const b1Spy = await spyCallsFor(page, 'B1-app');
    check('B1 页面定稿为 B 版、runIndex=1', b1 && b1.edition === 'B' && b1.runIndex === 1 && b1.cardCount === 120, { runIndex: b1?.runIndex });
    check(`B1 引擎测量 ${b1.measurementCalls} 次 = 33 且 ≤ 42；spy ${b1Spy.length} 一致`,
      b1.measurementCalls === 33 && b1.measurementCalls <= CFG.maxMeasurements && b1Spy.length === 33
        && new Set(b1Spy.map((c) => c.text)).size === 33 && b1Spy.every((c) => c.font.includes('Board120-B')),
      { engine: b1.measurementCalls, spy: b1Spy.length });
    const b1FontRead = b1.reads.find((r) => r.kind === 'glyph-font');
    const b1TableRead = b1.reads.find((r) => r.kind === 'width-table');
    check('B1 读取 B-full.woff2（54020 字节，含 serve.py +300ms 延时条件）与 widths-B.json（字节一致）',
      b1FontRead?.bytes === CFG.fonts.B.bytes && b1FontRead.cached === false
        && b1TableRead?.bytes === CFG.tables.B.bytes && b1TableRead.cached === false,
      { font: b1FontRead, table: b1TableRead });
    check('B1 出名单等待为正（节流+延时+4×CPU 下可观测）', b1.waitMs > 0, { waitMs: b1.waitMs, clickWallMs: b1WallMs });

    await markPhase('audit-B1');
    const auditB1 = await independentAudit(page, actualBase, 'B', 'Audit-B1');
    const b1AuditSpy = await spyCallsFor(page, 'audit-B1');
    check('B1 独立复测字体全覆盖且 33 次测量', auditB1.fontStatus === 'loaded' && auditB1.coverage.every(Boolean) && b1AuditSpy.length === 33,
      { coverage: auditB1.coverage, calls: b1AuditSpy.length });
    const b1MaxDiff = Math.max(...UNIQUE_KEYS.map((u) => Math.abs(b1.widths[u.key] - auditB1.widths[u.key])));
    const b1Recompute = recomputeLists(auditB1.widths);
    check(`B1 33 宽度与独立复测一致（最大差 ${b1MaxDiff.toFixed(3)}px）`, b1MaxDiff <= 0.01, { maxDiff: b1MaxDiff });
    check('B1 超宽集合与重算一致且数量为 82（B 版明显更宽，符合题面叙事）',
      JSON.stringify(b1.overIds) === JSON.stringify(b1Recompute.overIds) && b1.overIds.length === CFG.expectedOverCount.B,
      { page: b1.overIds.length, recomputed: b1Recompute.overIds.length });
    check('B1 恰好等宽边界 8 张（u=5 → 90=90 槽）判为可用',
      JSON.stringify(b1.equalUsableIds.sort()) === JSON.stringify([...CFG.expectedEqualIds.B].sort())
        && CFG.expectedEqualIds.B.every((id) => !b1.overIds.includes(id)),
      { equal: b1.equalUsableIds });
    check('B1 的 143 宽槽中 u=8（实测 144）等 16 张进入超宽名单',
      b1.summary.overBySlot['143'] === 16 && b1.summary.overBySlot['90'] === 66,
      b1.summary.overBySlot);
    report.phases.push({
      label: 'B1', edition: 'B', runIndex: b1.runIndex, engineCalls: b1.measurementCalls, spyCalls: b1Spy.length,
      waitMs: b1.waitMs, clickWallMs: b1WallMs, fontReadyWaitMs: b1.fontReadyWaitMs, budgetPass: b1.budgetPass,
      reads: b1.reads, auditFamily: auditB1.family, auditCoverage: auditB1.coverage, maxWidthDiff: Math.round(b1MaxDiff * 1000) / 1000,
      recomputedOverCount: b1Recompute.overIds.length, overCount: b1.summary.overCount, listMatch: JSON.stringify(b1.overIds) === JSON.stringify(b1Recompute.overIds),
      spyCallsDetail: b1Spy, auditCallsDetail: b1AuditSpy, auditWidths: auditB1.widths,
    });
    await screenshot(page, 'ow-02-B-list');

    // ===== 阶段 A2：回到 A 重新核验 =====
    await page.click('[data-ow-edition="A"]');
    await page.waitForFunction(() => document.querySelector('[data-ow-run]')?.getAttribute('data-edition') === 'A', null, { timeout: 5000 });
    const a2Wall = await (async () => {
      await markPhase('A2-app');
      const t0 = Date.now();
      await page.click('[data-ow-run][data-edition="A"]');
      const trace = await traceSwitch(page, 'A');
      // 回到 A 后复核期间，面板保留的是 A1 完整定稿（不是 B 名单）
      report.switchTraces.push({ label: 'B→A 回到 A（A 复核期间保留 A1 定稿）', ...assertAtomicTrace(trace, 'A', 'A', a1.overIds), trace });
      return { wallMs: Date.now() - t0 };
    })();
    const a2WallMs = a2Wall.wallMs;
    const a2State = await page.evaluate(() => window.__OVERWIDTH_BATCH__.getState());
    const a2 = a2State.lists.A;
    phaseArtifacts.A2 = a2;
    const a2Spy = await spyCallsFor(page, 'A2-app');
    check('A2 回到 A 后 runIndex=2（第二次 A 检查）且定稿存在', a2 && a2.runIndex === 2, { runIndex: a2?.runIndex });
    check(`A2 重新实测 ${a2.measurementCalls} 次 = 33 ≤ 42；spy ${a2Spy.length}`,
      a2.measurementCalls === 33 && a2Spy.length === 33 && a2Spy.every((c) => c.font.includes('Board120-A')),
      { engine: a2.measurementCalls, spy: a2Spy.length });
    const a2Reads = a2.reads;
    check('A2 材料读取命中会话缓存（A 字形/尺寸表不重复网络读取），但宽度仍重新实测',
      a2Reads.every((r) => r.cached === true) && a2.measurementCalls === 33,
      a2Reads.map((r) => ({ file: r.file, cached: r.cached, bytes: r.bytes })));
    check('提交日志恰为 A1→B1→A2 三次定稿',
      a2State.commits.length === 3 && a2State.commits.map((c) => c.edition).join('') === 'ABA'
        && a2State.commits.map((c) => c.runIndex).join(',') === '1,1,2',
      a2State.commits.map((c) => `${c.edition}#${c.runIndex}@${c.waitMs}ms/${c.overCount}`));
    check('A2 名单与冷开 A1 完全一致（超宽集合、等宽集合、33 宽度）',
      JSON.stringify(a2.overIds) === JSON.stringify(a1.overIds)
        && JSON.stringify(a2.equalUsableIds) === JSON.stringify(a1.equalUsableIds)
        && JSON.stringify(a2.widths) === JSON.stringify(a1.widths),
      { a1: a1.overIds.length, a2: a2.overIds.length });

    await markPhase('audit-A2');
    const auditA2 = await independentAudit(page, actualBase, 'A', 'Audit-A2');
    const a2AuditSpy = await spyCallsFor(page, 'audit-A2');
    const a2MaxDiff = Math.max(...UNIQUE_KEYS.map((u) => Math.abs(a2.widths[u.key] - auditA2.widths[u.key])));
    const a2Recompute = recomputeLists(auditA2.widths);
    check('A2 独立复测一致（33 宽度最大差 ≤0.01px，复测 33 次）', a2MaxDiff <= 0.01 && a2AuditSpy.length === 33, { maxDiff: a2MaxDiff });
    check('A2 超宽集合与重算一致且仍为 41', JSON.stringify(a2.overIds) === JSON.stringify(a2Recompute.overIds) && a2.overIds.length === 41,
      { page: a2.overIds.length, recomputed: a2Recompute.overIds.length });
    report.phases.push({
      label: 'A2', edition: 'A', runIndex: a2.runIndex, engineCalls: a2.measurementCalls, spyCalls: a2Spy.length,
      waitMs: a2.waitMs, clickWallMs: a2WallMs, fontReadyWaitMs: a2.fontReadyWaitMs, budgetPass: a2.budgetPass,
      reads: a2Reads, auditFamily: auditA2.family, auditCoverage: auditA2.coverage, maxWidthDiff: Math.round(a2MaxDiff * 1000) / 1000,
      recomputedOverCount: a2Recompute.overIds.length, overCount: a2.summary.overCount, listMatch: JSON.stringify(a2.overIds) === JSON.stringify(a2Recompute.overIds),
      spyCallsDetail: a2Spy, auditCallsDetail: a2AuditSpy, auditWidths: auditA2.widths,
    });
    await screenshot(page, 'ow-03-A-restored');

    // ---- 导出端到端：CSV + JSON（A2 当前选中） ----
    const csvDownloadPromise = page.waitForEvent('download', { timeout: 15000 });
    await page.click('[data-ow-export-csv="true"]');
    const csvDownload = await csvDownloadPromise;
    const csvPath = join(REPORT_DIR, 'overwidth-list-A.csv');
    await csvDownload.saveAs(csvPath);
    const csvText = readFileSync(csvPath, 'utf8');
    const csvLines = csvText.replace(/^﻿/, '').trim().split('\r\n');
    check('CSV 导出为 1 表头 + 120 数据行且含 BOM', csvLines.length === 121 && csvText.charCodeAt(0) === 0xfeff, { lines: csvLines.length });
    check('CSV 中 A 版超宽 S007 标记“超宽”，等宽边界 S033 标记“恰好等宽可用”',
      csvLines.some((l) => l.startsWith('S007,A,') && l.includes(',超宽,'))
        && csvLines.some((l) => l.startsWith('S033,A,') && l.includes('恰好等宽可用')),
      { s007: csvLines.find((l) => l.startsWith('S007,')), s033: csvLines.find((l) => l.startsWith('S033,')) });
    report.downloads.push({ kind: 'csv', suggested: csvDownload.suggestedFilename(), path: 'reports/overwidth/overwidth-list-A.csv', bytes: statSync(csvPath).size });

    const jsonDownloadPromise = page.waitForEvent('download', { timeout: 15000 });
    await page.click('[data-ow-export-json="true"]');
    const jsonDownload = await jsonDownloadPromise;
    const jsonDlPath = join(REPORT_DIR, 'overwidth-list-A-export.json');
    await jsonDownload.saveAs(jsonDlPath);
    const exportedJson = JSON.parse(readFileSync(jsonDlPath, 'utf8'));
    check('JSON 导出含完整定稿（schema/120 行/41 超宽）', exportedJson.schema === 'overwidth-list/v1' && exportedJson.rows.length === 120 && exportedJson.overIds.length === 41,
      { schema: exportedJson.schema, rows: exportedJson.rows?.length, over: exportedJson.overIds?.length });
    report.downloads.push({ kind: 'json', suggested: jsonDownload.suggestedFilename(), path: 'reports/overwidth/overwidth-list-A-export.json', bytes: statSync(jsonDlPath).size });

    // ---- 写出制版名单产物（A 取回到 A2 的最终定稿；B 取 B1） ----
    writeFileSync(join(REPORT_DIR, 'overwidth-list-A.json'), JSON.stringify(a2, null, 2));
    writeFileSync(join(REPORT_DIR, 'overwidth-list-B.json'), JSON.stringify(b1, null, 2));
    report.finalA = {
      overIds: a2.overIds, equalIds: a2.equalUsableIds,
      overRows: a2.overRows.map((r) => ({ id: r.id, areaName: r.areaName, units: r.units, codepoint: r.codepoint, measuredWidthPx: r.measuredWidthPx, slotWidth: r.slotWidth, excessPx: r.excessPx })),
    };
    report.finalB = {
      overIds: b1.overIds, equalIds: b1.equalUsableIds,
      overRows: b1.overRows.map((r) => ({ id: r.id, areaName: r.areaName, units: r.units, codepoint: r.codepoint, measuredWidthPx: r.measuredWidthPx, slotWidth: r.slotWidth, excessPx: r.excessPx })),
    };

    // ---- 网络流量汇总（按阶段归属；核验方 audit 的独立 FontFace 加载单独可见） ----
    await traffic.settle();
    const respByUrl = new Map();
    for (const r of traffic.responses) {
      const cur = respByUrl.get(r.url) || { bytes: 0, statuses: [] };
      cur.bytes += r.bytes;
      cur.statuses.push(r.status);
      respByUrl.set(r.url, cur);
    }
    const rows = [];
    let totalBytes = 0;
    for (const [url, agg] of traffic.requests) {
      const resp = respByUrl.get(url);
      const bytes = resp?.bytes || 0;
      totalBytes += bytes;
      rows.push({ url, requestCount: agg.count, phases: agg.phases, bytes, statuses: resp?.statuses || [] });
    }
    report.traffic = { rows, totalBytes, events: traffic.requestEvents };

    const eventsIn = (phase, suffix) =>
      traffic.requestEvents.filter((e) => e.phase === phase && e.url.endsWith(suffix));
    check('A1 引擎检查阶段实际读取 widths-A.json 与 A-full.woff2 各 1 次',
      eventsIn('A1-app', '/widths-A.json').length === 1 && eventsIn('A1-app', '/fonts/A-full.woff2').length === 1,
      traffic.requestEvents.filter((e) => e.phase === 'A1-app').map((e) => e.url.replace(actualBase, '')));
    check('B1 引擎检查阶段实际读取 widths-B.json 与 B-full.woff2 各 1 次（B 字形经 serve.py +300ms 延时）',
      eventsIn('B1-app', '/widths-B.json').length === 1 && eventsIn('B1-app', '/fonts/B-full.woff2').length === 1,
      traffic.requestEvents.filter((e) => e.phase === 'B1-app').map((e) => e.url.replace(actualBase, '')));
    check('A2 回到 A 的检查阶段零网络读取（字形/尺寸表会话缓存复用；宽度仍重新实测 33 次）',
      eventsIn('A2-app', '/widths-A.json').length === 0 && eventsIn('A2-app', '/fonts/A-full.woff2').length === 0,
      traffic.requestEvents.filter((e) => e.phase === 'A2-app').map((e) => e.url.replace(actualBase, '')));
    check('全程未请求主台分区字体 A-0/B-1/B-2（窄板视图只使用 A/B-full）',
      !traffic.requestEvents.some((e) => /\/fonts\/(A-0|B-1|B-2)\.woff2/.test(e.url)),
      [...new Set(traffic.requestEvents.map((e) => e.url.split('/').pop()))]);
    const hasFull200 = (file, expectedBytes) =>
      traffic.responses.some((r) => r.url.endsWith(`/fonts/${file}`) && r.status === 200 && r.bytes === expectedBytes);
    check('A-full/B-full 各有一次 200 完整响应且字节与附件一致（52672/54020；audit 复验 304/缓存不计入引擎读取）',
      hasFull200('A-full.woff2', CFG.fonts.A.bytes) && hasFull200('B-full.woff2', CFG.fonts.B.bytes),
      traffic.responses.filter((r) => r.url.includes('/fonts/')).map((r) => ({ file: r.url.split('/').pop(), status: r.status, bytes: r.bytes })));

    // ---- 控制台/页面错误 ----
    check('会话期间无未捕获页面错误', report.pageErrors.length === 0, report.pageErrors);
    const meaningfulConsole = report.consoleErrors.filter((t) => !/favicon|Failed to load resource.*404/i.test(t));
    check('会话期间无控制台错误（favicon 404 除外）', meaningfulConsole.length === 0, meaningfulConsole.slice(0, 5));
  } catch (err) {
    report.failures.push(String(err?.stack || err));
    console.error('[ERROR] 核验中断：', err?.message || err);
    try {
      if (page && !page.isClosed()) await screenshot(page, 'ow-error-state').catch(() => {});
    } catch {
      // ignore
    }
  } finally {
    report.checks = checkResults;
    report.ok = report.failures.length === 0 && checkResults.every((c) => c.pass);
    try {
      if (context) await context.close();
    } catch {
      // ignore
    }
    if (serverProc) {
      serverProc.kill('SIGTERM');
      await sleep(300);
      try {
        serverProc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      logStream?.end();
    } catch {
      // ignore
    }
    writeFileSync(join(REPORT_DIR, 'overwidth-run-report.json'), JSON.stringify(report, null, 2));
    writeFileSync(join(REPORT_DIR, 'OVERWIDTH-REPORT.md'), renderMarkdown(report));
    console.log('\n================ 窄板超宽核验汇总 ================');
    console.log(`断言 ${checkResults.filter((c) => c.pass).length}/${checkResults.length} 通过；总体 ${report.ok ? 'PASS' : 'FAIL'}`);
    console.log(`报告：reports/overwidth/OVERWIDTH-REPORT.md / overwidth-run-report.json`);
    process.exit(report.ok ? 0 : 1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
