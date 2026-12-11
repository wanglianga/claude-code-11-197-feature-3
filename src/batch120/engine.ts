// 窄板超宽名单引擎（框架无关的单例控制器）。
//
// 关键纪律（对应题面与旧工具的缺陷）：
//  1. 必须等当前版 full 字形 FontFace 加载、document.fonts.ready 与双 rAF
//     成形、并确认三个区域 PUA 码位 fonts.check 通过后才开始测量——
//     不在字形未成形时用回退字体给出结论。
//  2. 120 张牌只有 33 种不同符号串；每种串在一次检查中只发起一次
//     Canvas measureText（计数硬上限 42），120 行结果全部由 33 个宽度映射。
//  3. 名单只在全部 120 行测量/判定/校验完成后【原子提交】到 lists[edition]；
//     换版核验进行中只保留该版上一定稿或锁定占位，绝不发布半份新名单。
//  4. 每次读取字形文件或尺寸资料表都写入 reads 留痕（含缓存复用标记、字节、耗时）。

import { assetUrl } from '../lib/urls';
import {
  BATCH_CARDS,
  BATCH_FONT_SIZE_PX,
  MAX_MEASUREMENTS_PER_CHECK,
  UNIQUE_STRINGS,
  artifactToCsv,
  artifactToPlateText,
  decideWidth,
  uniqueKeyOf,
  type Edition,
  type EngineSnapshot,
  type ListArtifact,
  type MaterialReadRecord,
  type CardWidthRow,
  type CommitEvent,
} from './model';

const STORAGE_KEY = 'overwidth-list-v1';

/** 每版使用的工程字体族名（与文件名对应；独立于系统回退栈，避免量到回退字形） */
export const BATCH_FAMILY: Record<Edition, string> = {
  A: 'Board120-A',
  B: 'Board120-B',
};

export interface HarnessCdpConditions {
  cpuRate?: number | null;
  downloadKiBps?: number | null;
  rttMs?: number | null;
  bFontExtraDelayMs?: number | null;
}

declare global {
  interface Window {
    __OVERWIDTH_BATCH__?: OverwidthWindowApi;
    __OW_RUN_CONDITIONS__?: HarnessCdpConditions;
  }
}

export interface OverwidthWindowApi {
  /** 执行一次指定版次的完整检查并原子提交定稿名单 */
  run: (edition?: Edition) => Promise<ListArtifact>;
  /** 读取引擎快照（含各版定稿、运行态、提交日志、读取记录） */
  getState: () => EngineSnapshot;
  getList: (edition: Edition) => ListArtifact | null;
  exportCsv: (edition: Edition) => string;
  exportPlateText: (edition: Edition) => string;
  model: {
    cardCount: number;
    uniqueStringCount: number;
    maxMeasurementsPerCheck: number;
  };
}

interface FontMaterial {
  family: string;
  url: string;
  file: string;
  bytes: number;
  loadMs: number;
}

interface TableMaterial {
  table: Record<string, number>;
  bytes: number;
  fetchMs: number;
}

const emptyRun = (message: string): EngineSnapshot['runs'][Edition] => ({
  phase: 'idle',
  message,
  waitMs: 0,
  measurementCalls: 0,
  error: null,
  startedAtPerf: null,
  committedAtPerf: null,
});

function loadPersistedLists(): Record<Edition, ListArtifact | null> {
  const fallback: Record<Edition, ListArtifact | null> = { A: null, B: null };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { lists?: Partial<Record<Edition, ListArtifact>> };
    for (const ed of ['A', 'B'] as Edition[]) {
      const a = parsed.lists?.[ed];
      if (a && a.schema === 'overwidth-list/v1' && Array.isArray(a.rows) && a.rows.length === BATCH_CARDS.length) {
        fallback[ed] = a;
      }
    }
  } catch {
    // 存储不可用或数据损坏时按无定稿处理
  }
  return fallback;
}

const raf2 = (): Promise<void> =>
  new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });

const areaGlyphChar = (area: number): string => String.fromCharCode(0xe100 + 0x200 * area);

class OverwidthEngine {
  private snapshot: EngineSnapshot = {
    selectedEdition: 'A',
    runs: {
      A: emptyRun('尚未生成 A 版名单：冷开后点击“生成 A 版超宽名单”'),
      B: emptyRun('尚未检查 B 版'),
    },
    lists: loadPersistedLists(),
    commits: [],
    lastReads: [],
    lastRunEdition: null,
  };

  private listeners = new Set<(s: EngineSnapshot) => void>();
  private runPromises = new Map<Edition, Promise<ListArtifact>>();
  private runCounts: Record<Edition, number> = { A: 0, B: 0 };
  private commitSeq = 0;

  /** 字体材料会话级缓存：同一版切换回来不重复下载/解析 */
  private fontMaterials = new Map<Edition, Promise<FontMaterial>>();
  /** 尺寸资料表会话级缓存 */
  private tableMaterials = new Map<Edition, Promise<TableMaterial>>();

  subscribe = (listener: (s: EngineSnapshot) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): EngineSnapshot => this.snapshot;

  private emit(): void {
    for (const listener of this.listeners) listener(this.snapshot);
  }

  private patchRun(edition: Edition, patch: Partial<EngineSnapshot['runs'][Edition]>): void {
    this.snapshot = {
      ...this.snapshot,
      runs: { ...this.snapshot.runs, [edition]: { ...this.snapshot.runs[edition], ...patch } },
    };
    this.emit();
  }

  setSelectedEdition(edition: Edition): void {
    if (this.snapshot.selectedEdition === edition) return;
    this.snapshot = { ...this.snapshot, selectedEdition: edition };
    this.emit();
  }

  private persistLists(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ lists: this.snapshot.lists }));
    } catch {
      // 隐私模式/配额不足时仅保留内存定稿
    }
  }

  private loadTable(edition: Edition): Promise<TableMaterial> {
    const existing = this.tableMaterials.get(edition);
    if (existing) return existing;
    const url = assetUrl(`widths-${edition}.json`);
    const pending = (async (): Promise<TableMaterial> => {
      const t0 = performance.now();
      const res = await fetch(url, { cache: 'default' });
      if (!res.ok) throw new Error(`尺寸资料 widths-${edition}.json 读取失败：HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const table = JSON.parse(new TextDecoder().decode(buf)) as Record<string, number>;
      return { table, bytes: buf.byteLength, fetchMs: Math.round(performance.now() - t0) };
    })();
    this.tableMaterials.set(edition, pending);
    pending.catch(() => this.tableMaterials.delete(edition));
    return pending;
  }

  private loadFont(edition: Edition): Promise<FontMaterial> {
    const existing = this.fontMaterials.get(edition);
    if (existing) return existing;
    const url = assetUrl(`fonts/${edition}-full.woff2`);
    const family = BATCH_FAMILY[edition];
    const pending = (async (): Promise<FontMaterial> => {
      const t0 = performance.now();
      const face = new FontFace(family, `url("${url}")`);
      await face.load();
      document.fonts.add(face);
      await document.fonts.ready;
      // 双 rAF：确保新字体的字形已经完成至少一次排版/绘制
      await raf2();
      const loadMs = Math.round(performance.now() - t0);
      const entries = performance.getEntriesByName(url, 'resource');
      const last = entries[entries.length - 1] as PerformanceResourceTiming | undefined;
      return {
        family,
        url,
        file: `${edition}-full.woff2`,
        bytes: last?.encodedBodySize ?? 0,
        loadMs,
      };
    })();
    this.fontMaterials.set(edition, pending);
    pending.catch(() => this.fontMaterials.delete(edition));
    return pending;
  }

  /** 执行一次版次检查；同一版并发调用复用同一 Promise */
  run(edition: Edition = this.snapshot.selectedEdition): Promise<ListArtifact> {
    const inflight = this.runPromises.get(edition);
    if (inflight) return inflight;
    const promise = this.executeRun(edition).finally(() => {
      this.runPromises.delete(edition);
    });
    this.runPromises.set(edition, promise);
    return promise;
  }

  private async executeRun(edition: Edition): Promise<ListArtifact> {
    const runIndex = (this.runCounts[edition] += 1);
    const runT0 = performance.now();
    const runStartWall = Date.now();
    const startedAtIso = new Date(runStartWall).toISOString();
    const reads: MaterialReadRecord[] = [];
    let readSeq = 0;
    const nextReadSeq = () => {
      readSeq += 1;
      return readSeq;
    };

    this.snapshot = { ...this.snapshot, selectedEdition: edition };
    this.patchRun(edition, {
      phase: 'reading-materials',
      message: `正在读取 ${edition} 版尺寸资料 widths-${edition}.json…`,
      waitMs: 0,
      measurementCalls: 0,
      error: null,
      startedAtPerf: runT0,
      committedAtPerf: null,
    });

    try {
      // ---- 1) 读取随题尺寸资料表（留痕；仅作校对参照，不参与判定） ----
      const tableWasCached = this.tableMaterials.has(edition);
      const tableMat = await this.loadTable(edition);
      reads.push({
        seq: nextReadSeq(),
        kind: 'width-table',
        edition,
        url: assetUrl(`widths-${edition}.json`),
        file: `widths-${edition}.json`,
        status: 'ok',
        bytes: tableMat.bytes,
        durationMs: tableWasCached ? 0 : tableMat.fetchMs,
        cached: tableWasCached,
        detail: `尺寸资料表 ${Object.keys(tableMat.table).length} 个键（<区域>-<重复档>），供与浏览器实测对照`,
        atMs: Math.round(performance.now() - runT0),
      });
      this.patchRun(edition, {
        phase: 'shaping-glyphs',
        message: `尺寸资料已读取；正在加载 ${edition} 版完整字形 ${edition}-full.woff2 并等待最终成形…`,
      });

      // ---- 2) 加载当前版 full 字形并等待真正成形 ----
      const fontWasCached = this.fontMaterials.has(edition);
      const fontMat = await this.loadFont(edition);
      const coverage = [0, 1, 2].map((area) => {
        try {
          return document.fonts.check(`${BATCH_FONT_SIZE_PX}px "${fontMat.family}"`, areaGlyphChar(area));
        } catch {
          return false;
        }
      });
      if (!coverage.every(Boolean)) {
        throw new Error(`字形 ${fontMat.file} 未覆盖三个区域 PUA 码位（fonts.check=${JSON.stringify(coverage)}），不能出名单`);
      }
      reads.push({
        seq: nextReadSeq(),
        kind: 'glyph-font',
        edition,
        url: fontMat.url,
        file: fontMat.file,
        status: 'ok',
        bytes: fontMat.bytes || null,
        durationMs: fontWasCached ? 0 : fontMat.loadMs,
        cached: fontWasCached,
        detail: `FontFace 族 ${fontMat.family} 已加载并入文档字体集；三区码位 fonts.check 全通过；成形等待 ${fontMat.loadMs}ms`,
        atMs: Math.round(performance.now() - runT0),
      });

      // ---- 3) 对 33 种去重符号串各发起恰好一次浏览器文字宽度测量 ----
      this.patchRun(edition, {
        phase: 'measuring',
        message: `字形已成形；以 ${BATCH_FONT_SIZE_PX} CSS px 实测 ${UNIQUE_STRINGS.length} 种去重符号串（120 牌复用）…`,
      });
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建 Canvas 2D 测量上下文');

      const widths: Record<string, number> = {};
      const rawWidths: Record<string, number> = {};
      let measurementCalls = 0;
      for (const u of UNIQUE_STRINGS) {
        ctx.font = `${BATCH_FONT_SIZE_PX}px "${fontMat.family}"`;
        const raw = ctx.measureText(u.text).width;
        measurementCalls += 1;
        if (!Number.isFinite(raw) || raw <= 0) {
          throw new Error(`符号串 ${u.key}（${u.codepoint}×${u.units}）实测宽度异常：${String(raw)}`);
        }
        rawWidths[u.key] = raw;
        widths[u.key] = Math.round(raw * 1000) / 1000;
      }
      if (measurementCalls > MAX_MEASUREMENTS_PER_CHECK) {
        throw new Error(`本次检查实际测量 ${measurementCalls} 次，超过上限 ${MAX_MEASUREMENTS_PER_CHECK}`);
      }

      // ---- 4) 120 张牌逐牌映射宽度并按槽宽判定（严格大于才超宽，等宽可用） ----
      const rows: CardWidthRow[] = BATCH_CARDS.map((card) => {
        const key = uniqueKeyOf(card.area, card.units);
        const decision = decideWidth(rawWidths[key], card.slotWidth);
        return {
          ...card,
          measuredWidthPx: decision.widthPx,
          rawWidthPx: Math.round(rawWidths[key] * 10000) / 10000,
          over: decision.over,
          equal: decision.equal,
          usable: decision.usable,
          excessPx: decision.excessPx,
        };
      });

      const overRows = rows.filter((r) => r.over);
      const equalUsableIds = rows.filter((r) => r.equal).map((r) => r.id);
      const overBySlot: Record<string, number> = {};
      for (const r of overRows) overBySlot[String(r.slotWidth)] = (overBySlot[String(r.slotWidth)] ?? 0) + 1;
      const maxWidthPx = rows.reduce((m, r) => Math.max(m, r.measuredWidthPx), 0);

      const harness = window.__OW_RUN_CONDITIONS__ ?? null;
      const waitMs = Math.round(performance.now() - runT0);
      const commitEvent: CommitEvent = {
        seq: this.commitSeq + 1,
        edition,
        atIso: new Date().toISOString(),
        waitMs,
        overCount: overRows.length,
        measurementCalls,
        runIndex,
      };

      const artifact: ListArtifact = {
        schema: 'overwidth-list/v1',
        edition,
        runIndex,
        title: `${edition} 版窄板超宽名单（24px 最终成形）`,
        fontSizePx: BATCH_FONT_SIZE_PX,
        fontFamily: fontMat.family,
        fontUrl: fontMat.url,
        fontFile: fontMat.file,
        widthTableUrl: assetUrl(`widths-${edition}.json`),
        widthTableFile: `widths-${edition}.json`,
        generatedAtIso: commitEvent.atIso,
        runStartedAtIso: startedAtIso,
        waitMs,
        fontReadyWaitMs: fontMat.loadMs,
        measurementCalls,
        maxMeasurementBudget: MAX_MEASUREMENTS_PER_CHECK,
        budgetPass: measurementCalls <= MAX_MEASUREMENTS_PER_CHECK,
        uniqueStringCount: UNIQUE_STRINGS.length,
        cardCount: BATCH_CARDS.length,
        repeatedCardLookups: BATCH_CARDS.length - UNIQUE_STRINGS.length,
        reads,
        widths,
        tableReference: tableMat.table,
        rows,
        overRows,
        overIds: overRows.map((r) => r.id),
        equalUsableIds,
        summary: {
          overCount: overRows.length,
          usableCount: BATCH_CARDS.length - overRows.length,
          equalCount: equalUsableIds.length,
          overBySlot,
          maxWidthPx: Math.round(maxWidthPx * 1000) / 1000,
        },
        conditions: {
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio || 1,
          userAgent: navigator.userAgent,
          cdp: {
            cpuRate: harness?.cpuRate ?? null,
            downloadKiBps: harness?.downloadKiBps ?? null,
            rttMs: harness?.rttMs ?? null,
            bFontExtraDelayMs: harness?.bFontExtraDelayMs ?? null,
          },
        },
      };

      // ---- 5) 原子提交：完整名单一次性发布；换版半份结果永远不会到达这里 ----
      this.commitSeq += 1;
      this.snapshot = {
        ...this.snapshot,
        lists: { ...this.snapshot.lists, [edition]: artifact },
        commits: [...this.snapshot.commits, commitEvent],
        lastReads: reads,
        lastRunEdition: edition,
        runs: {
          ...this.snapshot.runs,
          [edition]: {
            phase: 'ready',
            message: `${edition} 版名单已定稿：超宽 ${artifact.summary.overCount} 张 / 共 ${BATCH_CARDS.length} 张；实测 ${measurementCalls} 次（上限 ${MAX_MEASUREMENTS_PER_CHECK}），等待 ${waitMs}ms`,
            waitMs,
            measurementCalls,
            error: null,
            startedAtPerf: runT0,
            committedAtPerf: performance.now(),
          },
        },
      };
      this.persistLists();
      this.emit();
      return artifact;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.patchRun(edition, { phase: 'error', message: `本次 ${edition} 版检查失败：${message}（上一定稿名单保留，不会发布半份结果）`, error: message });
      throw err;
    }
  }

  exportCsv(edition: Edition): string {
    const list = this.snapshot.lists[edition];
    if (!list) throw new Error(`${edition} 版名单尚未定稿，无法导出`);
    return artifactToCsv(list);
  }

  exportPlateText(edition: Edition): string {
    const list = this.snapshot.lists[edition];
    if (!list) throw new Error(`${edition} 版名单尚未定稿，无法导出`);
    return artifactToPlateText(list);
  }
}

export const overwidthEngine = new OverwidthEngine();

const windowApi: OverwidthWindowApi = {
  run: (edition) => overwidthEngine.run(edition),
  getState: () => overwidthEngine.getSnapshot(),
  getList: (edition) => overwidthEngine.getSnapshot().lists[edition],
  exportCsv: (edition) => overwidthEngine.exportCsv(edition),
  exportPlateText: (edition) => overwidthEngine.exportPlateText(edition),
  model: {
    cardCount: BATCH_CARDS.length,
    uniqueStringCount: UNIQUE_STRINGS.length,
    maxMeasurementsPerCheck: MAX_MEASUREMENTS_PER_CHECK,
  },
};

if (typeof window !== 'undefined') {
  window.__OVERWIDTH_BATCH__ = windowApi;
}
