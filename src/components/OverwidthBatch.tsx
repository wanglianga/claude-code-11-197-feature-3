import { useEffect, useState } from 'react';
import { overwidthEngine } from '../batch120/engine';
import {
  BATCH_CARDS,
  BATCH_FONT_SIZE_PX,
  MAX_MEASUREMENTS_PER_CHECK,
  UNIQUE_STRINGS,
  type Edition,
  type EngineSnapshot,
  type ListArtifact,
} from '../batch120/model';

const BUSY_PHASES = new Set(['reading-materials', 'shaping-glyphs', 'measuring', 'committing']);

function downloadText(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function formatIso(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

function Stat({ label, value, testId, tone }: { label: string; value: string | number; testId?: string; tone?: 'ok' | 'bad' | 'warn' }) {
  return (
    <div className={`ow-stat${tone ? ` ow-stat-${tone}` : ''}`}>
      <span className="ow-stat-label">{label}</span>
      <span className="ow-stat-value" data-ow-stat={testId ?? label}>{value}</span>
    </div>
  );
}

export function OverwidthBatch() {
  const [snap, setSnap] = useState<EngineSnapshot>(() => overwidthEngine.getSnapshot());

  useEffect(() => overwidthEngine.subscribe(setSnap), []);

  const edition: Edition = snap.selectedEdition;
  const run = snap.runs[edition];
  const list: ListArtifact | null = snap.lists[edition];
  const busy = BUSY_PHASES.has(run.phase);
  const showRecheckBanner = busy && list !== null;
  const showLocked = busy && list === null;

  const handleRun = () => {
    // 引擎内部保证同一版并发复用、失败保留上一定稿；这里只触发并同步快照
    void overwidthEngine.run(edition).catch(() => {
      // 错误已写入引擎快照（run.phase=error），订阅会刷新界面
    });
  };

  const handleExportCsv = () => {
    if (!list) return;
    downloadText(`overwidth-list-${edition}-24px.csv`, overwidthEngine.exportCsv(edition), 'text/csv;charset=utf-8');
  };
  const handleExportJson = () => {
    if (!list) return;
    downloadText(`overwidth-list-${edition}-24px.json`, JSON.stringify(list, null, 2), 'application/json;charset=utf-8');
  };
  const handleExportTxt = () => {
    if (!list) return;
    downloadText(`overwidth-list-${edition}-ids.txt`, overwidthEngine.exportPlateText(edition), 'text/plain;charset=utf-8');
  };

  const ledgerView = list
    ? {
        schema: list.schema,
        edition: list.edition,
        runIndex: list.runIndex,
        fontSizePx: list.fontSizePx,
        waitMs: list.waitMs,
        fontReadyWaitMs: list.fontReadyWaitMs,
        measurementCalls: list.measurementCalls,
        maxMeasurementBudget: list.maxMeasurementBudget,
        budgetPass: list.budgetPass,
        uniqueStringCount: list.uniqueStringCount,
        cardCount: list.cardCount,
        repeatedCardLookups: list.repeatedCardLookups,
        overCount: list.summary.overCount,
        equalUsableIds: list.equalUsableIds,
        overIds: list.overIds,
        reads: list.reads.map((r) => ({ seq: r.seq, kind: r.kind, file: r.file, cached: r.cached, bytes: r.bytes, durationMs: r.durationMs, atMs: r.atMs, status: r.status })),
      }
    : { phase: run.phase, message: run.message, measurementCalls: run.measurementCalls, error: run.error };

  return (
    <main className="ow-app" data-overwidth-app="true" data-route="overwidth-120">
      <header className="ow-header">
        <div className="ow-header-text">
          <a className="ow-back" href="#/" data-nav-home="true">← 返回三块牌签认校样台</a>
          <h1>窄板 120 牌 · 24px 超宽名单（制版用）</h1>
          <p className="ow-subtitle">
            同批 120 张样牌重复使用 <strong>{UNIQUE_STRINGS.length}</strong> 种符号串（3 区域 × 3–13 重复档），
            槽宽各为 <strong>90 / 143 CSS px</strong>。以当前版字体<strong>最终成形</strong>后
            <strong> 24 CSS px</strong> 的浏览器实测字宽与本牌槽宽比较：
            <code>实测宽度 &gt; 槽宽</code> 列入超宽名单；<code>恰好等宽</code> 仍可制版。
          </p>
        </div>
      </header>

      <section className="ow-controls" aria-label="版次与检查控制">
        <div className="ow-edition-switch" role="group" aria-label="选择符号版次">
          {(['A', 'B'] as Edition[]).map((ed) => (
            <button
              key={ed}
              type="button"
              className={`ow-edition-btn ow-edition-${ed.toLowerCase()}${edition === ed ? ' is-active' : ''}`}
              data-ow-edition={ed}
              aria-pressed={edition === ed}
              onClick={() => overwidthEngine.setSelectedEdition(ed)}
            >
              {ed} 版字形
              <span className="ow-edition-badge" data-ow-edition-count={ed}>
                {snap.lists[ed] ? `超宽 ${snap.lists[ed]!.summary.overCount}` : '未定稿'}
              </span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className="ow-run-btn"
          data-ow-run="true"
          data-edition={edition}
          disabled={busy}
          onClick={handleRun}
        >
          {busy ? `${edition} 版核验中…` : list ? `重新核验并定稿 ${edition} 版名单` : `冷开生成 ${edition} 版超宽名单`}
        </button>
        <div className="ow-exports">
          <button type="button" data-ow-export-csv="true" disabled={!list} onClick={handleExportCsv}>下载制版 CSV</button>
          <button type="button" data-ow-export-json="true" disabled={!list} onClick={handleExportJson}>下载完整 JSON</button>
          <button type="button" data-ow-export-txt="true" disabled={!list} onClick={handleExportTxt}>下载牌号 TXT</button>
        </div>
      </section>

      <p className={`ow-status ow-status-${run.phase}`} role="status" aria-live="polite" data-ow-status="true" data-phase={run.phase} data-edition={edition}>
        <span className="ow-status-dot" aria-hidden="true" />
        {run.message}
      </p>

      <section className="ow-stats" aria-label="本次检查度量">
        <Stat label="本批牌数" value={BATCH_CARDS.length} />
        <Stat label="去重符号串" value={UNIQUE_STRINGS.length} />
        <Stat label="本次实测次数" value={list ? list.measurementCalls : run.measurementCalls || '—'} testId="measure-count" tone={(list?.measurementCalls ?? 0) > MAX_MEASUREMENTS_PER_CHECK ? 'bad' : 'ok'} />
        <Stat label="测量上限" value={MAX_MEASUREMENTS_PER_CHECK} />
        <Stat label="出名单等待" value={list ? `${list.waitMs} ms` : busy ? '测量中…' : '—'} testId="wait-ms" />
        <Stat label="超宽牌数" value={list ? list.summary.overCount : '—'} tone={list ? 'bad' : undefined} />
        <Stat label="恰好等宽可用" value={list ? list.equalUsableIds.length : '—'} tone="warn" />
      </section>

      {showRecheckBanner && (
        <div className="ow-switch-banner" data-ow-recheck="true" role="note">
          正在按 {edition} 版当前成形字形重新核验；下方仍为该版<strong>上一次已定稿名单</strong>（{list!.generatedAtIso}），
          新名单原子定稿前，本次换版/复核的半份结果不得用于制版。
        </div>
      )}
      {showLocked && (
        <div className="ow-locked" data-ow-locked="true" role="note">
          <strong>{edition} 版名单核验中，尚未定稿。</strong>
          字形成形与 33 种符号串测量全部完成并通过一致性校验前，这里不发布任何 {edition} 版超宽牌号——换版期间的半份结果不能用于制版。
        </div>
      )}
      {run.phase === 'error' && (
        <div className="ow-error" data-ow-error="true" role="alert">{run.error}</div>
      )}

      <section
        className="ow-plate"
        data-ow-plate="true"
        data-edition={edition}
        data-phase={run.phase}
        data-committed-at={list?.generatedAtIso ?? ''}
        data-run-index={list?.runIndex ?? ''}
        aria-label={`${edition} 版可制版超宽名单`}
      >
        <div className="ow-plate-head">
          <h2>
            {edition} 版超宽名单
            {list && <span className={`ow-plate-count ow-plate-count-${list.summary.overCount ? 'over' : 'fit'}`} data-ow-over-count>{list.summary.overCount} 张</span>}
          </h2>
          <p className="ow-plate-meta">
            字号 {BATCH_FONT_SIZE_PX} CSS px · 字体族 <code>{list?.fontFamily ?? BATCH_FAMILY_PLACEHOLDER}</code>
            {list && <> · 定稿 {formatIso(list.generatedAtIso)} · 第 {list.runIndex} 次检查 · 实测 {list.measurementCalls}/{MAX_MEASUREMENTS_PER_CHECK} 次 · 等待 {list.waitMs}ms</>}
          </p>
        </div>

        <div className="ow-list-wrap">
          <div className="ow-list-label">超宽牌号（<code>实测字宽 &gt; 槽宽</code>，按牌号排序）：</div>
          <div className="ow-list" data-ow-list="true" data-list-edition={list ? list.edition : ''} data-list-run-index={list?.runIndex ?? ''}>
            {list && list.overIds.length === 0 && <span className="ow-list-empty">本版无超宽牌</span>}
            {list?.overIds.map((id) => (
              <span key={id} className="ow-chip ow-chip-over" data-ow-over-id={id} title={`${id} 实测 ${list.rows.find((r) => r.id === id)?.measuredWidthPx}px / 槽 ${list.rows.find((r) => r.id === id)?.slotWidth}px`}>
                {id}
              </span>
            ))}
          </div>
          {list && (
            <div className="ow-equal" data-ow-equal="true">
              <span className="ow-list-label">恰好等宽、按题意仍可用（{list.equalUsableIds.length} 张，不进超宽名单）：</span>
              <div className="ow-list ow-list-equal">
                {list.equalUsableIds.length === 0 && <span className="ow-list-empty">无</span>}
                {list.equalUsableIds.map((id) => {
                  const row = list.rows.find((r) => r.id === id);
                  return (
                    <span key={id} className="ow-chip ow-chip-equal" data-ow-equal-id={id} title={`实测 ${row?.measuredWidthPx}px = 槽 ${row?.slotWidth}px`}>
                      {id} <em>{row?.measuredWidthPx}={row?.slotWidth}</em>
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="ow-records" aria-label="读取与测量留痕">
        <h2>各次字形 / 尺寸资料读取与测量记录</h2>
        <div className="ow-table-scroll">
          <table className="ow-table" data-ow-reads-table="true">
            <thead>
              <tr><th>#</th><th>类型</th><th>资料文件</th><th>版次</th><th>网络读取</th><th>字节</th><th>耗时 ms</th><th>相对检查 ms</th><th>说明</th></tr>
            </thead>
            <tbody data-ow-reads="true">
              {(list?.reads ?? snap.lastReads).map((r) => (
                <tr key={`${list?.generatedAtIso ?? 'last'}-${r.seq}`} data-ow-read-row={r.seq}>
                  <td>{r.seq}</td>
                  <td>{r.kind === 'glyph-font' ? '字形文件' : '尺寸资料'}</td>
                  <td className="ow-mono">{r.file}</td>
                  <td>{r.edition}</td>
                  <td>{r.cached ? <span className="ow-tag ow-tag-cached">会话缓存复用</span> : <span className="ow-tag ow-tag-net">实际读取</span>}</td>
                  <td className="ow-mono">{r.bytes ?? '—'}</td>
                  <td className="ow-mono">{r.durationMs ?? '—'}</td>
                  <td className="ow-mono">{r.atMs}</td>
                  <td className="ow-read-detail">{r.detail}</td>
                </tr>
              ))}
              {!list && snap.lastReads.length === 0 && (
                <tr><td colSpan={9} className="ow-table-empty">尚未执行检查；每次检查会在此记录 widths-*.json 尺寸资料与 *-full.woff2 字形的读取、字节、耗时与成形核对。</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <pre className="ow-ledger" data-ow-ledger="true">{JSON.stringify(ledgerView, null, 2)}</pre>
      </section>

      <section className="ow-commits" aria-label="定稿提交日志">
        <h2>定稿提交日志（A 冷开 → B 检查 → 回到 A）</h2>
        <table className="ow-table">
          <thead><tr><th>提交序号</th><th>版次</th><th>该版第几次检查</th><th>定稿时间</th><th>出名单等待 ms</th><th>实测次数</th><th>超宽数</th></tr></thead>
          <tbody data-ow-commits="true">
            {snap.commits.length === 0 && <tr><td colSpan={7} className="ow-table-empty">暂无定稿提交。</td></tr>}
            {snap.commits.map((c) => (
              <tr key={c.seq} data-ow-commit-seq={c.seq} data-ow-commit-edition={c.edition}>
                <td>{c.seq}</td><td>{c.edition}</td><td>{c.runIndex}</td><td>{formatIso(c.atIso)}</td>
                <td className="ow-mono">{c.waitMs}</td><td className="ow-mono">{c.measurementCalls}</td><td className="ow-mono ow-strong-bad">{c.overCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="ow-rows-section" aria-label="120 牌逐牌宽度与判定">
        <h2>120 张牌逐牌实测与槽宽比对</h2>
        <p className="ow-hint">符号列以对应版次 Board120 族、24 CSS px 实际成形渲染；宽度为浏览器 Canvas <code>measureText</code> 实测（每串仅测一次，120 行映射 33 个宽度）。</p>
        <div className="ow-table-scroll ow-rows-scroll">
          <table className="ow-table ow-rows-table">
            <thead>
              <tr><th>牌号</th><th>区域</th><th>重复档</th><th>码位</th><th>24px 成形符号串</th><th>槽宽 px</th><th>实测字宽 px</th><th>判定</th><th>超出 px</th></tr>
            </thead>
            <tbody data-ow-rows="true">
              {list
                ? list.rows.map((r) => (
                    <tr key={r.id} data-ow-row={r.id} data-over={r.over ? 'true' : 'false'} data-equal={r.equal ? 'true' : 'false'} data-slot={r.slotWidth} data-width={r.measuredWidthPx}>
                      <td className="ow-mono ow-id">{r.id}</td>
                      <td>{r.areaName}（{r.area}）</td>
                      <td className="ow-mono">{r.units}</td>
                      <td className="ow-mono">{r.codepoint}</td>
                      <td>
                        <span
                          className="ow-glyph-cell"
                          data-ow-glyph={r.id}
                          style={{ fontFamily: `"${list.fontFamily}", "WenQuanYi Zen Hei", "DejaVu Sans", sans-serif`, fontSize: `${BATCH_FONT_SIZE_PX}px` }}
                        >
                          {r.text}
                        </span>
                      </td>
                      <td className="ow-mono">{r.slotWidth}</td>
                      <td className="ow-mono">{r.measuredWidthPx}</td>
                      <td>
                        {r.over ? <span className="ow-verdict ow-verdict-over">超宽</span> : r.equal ? <span className="ow-verdict ow-verdict-equal">等宽可用</span> : <span className="ow-verdict ow-verdict-fit">可用</span>}
                      </td>
                      <td className="ow-mono">{r.excessPx}</td>
                    </tr>
                  ))
                : BATCH_CARDS.map((c) => (
                    <tr key={c.id} data-ow-row={c.id} data-pending="true">
                      <td className="ow-mono ow-id">{c.id}</td>
                      <td>{c.areaName}（{c.area}）</td>
                      <td className="ow-mono">{c.units}</td>
                      <td className="ow-mono">{c.codepoint}</td>
                      <td><span className="ow-glyph-cell" style={{ fontSize: `${BATCH_FONT_SIZE_PX}px` }}>{c.text}</span></td>
                      <td className="ow-mono">{c.slotWidth}</td>
                      <td className="ow-mono ow-muted">待测量</td>
                      <td><span className="ow-verdict ow-verdict-pending">待检查</span></td>
                      <td className="ow-mono">—</td>
                    </tr>
                  ))}
            </tbody>
          </table>
        </div>
      </section>

      <footer className="ow-footer">
        <p>
          规定核验：720×640 视口 · CDP CPU 4× 降速 · 全新 profile 冷开 · 网络 300 KiB/s 下载 / 100ms 往返 ·
          serve.py 对 <code>/fonts/B-*</code> 额外延时 300ms；顺序为冷开 A 出名单 → 查 B → 回到 A。
          自动化证据与逐次记录见 <code>reports/overwidth/</code>，复现命令 <code>npm run verify:ow</code>。
        </p>
      </footer>
    </main>
  );
}

const BATCH_FAMILY_PLACEHOLDER = 'Board120-A / Board120-B';
