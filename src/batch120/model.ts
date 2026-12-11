// 窄板批次（120 张样牌）的领域模型与题目固定数据。
//
// 数据严格复现复现附件 case-3（VITE_SIGN_CASE=3）的样牌生成式：
//   第 i 张（0-based）：牌号 S(i+1)，区域 i%3，符号重复次数 i%11+3（3..13），
//   槽宽 i%4===0 时 143 CSS px，否则 90 CSS px。
// 符号串为当前版该区私用区首枚符号（U+E100 + 0x200*area）重复 units 次；
// 同一批只有 3 区域 × 11 档 = 33 种不同符号串，但分布在 120 张牌上。
//
// 判定口径（题面）：符号串在【当前版字体、最终成形、24 CSS 像素字号】下的
// 浏览器实际前进宽度 w 与本牌槽宽 s 比较；w > s 才是超宽，w === s 恰好等宽仍可用。

export type Edition = 'A' | 'B';

export const BATCH_SIZE = 120;
export const BATCH_FONT_SIZE_PX = 24;
/** 每次检查为本批实际发起的浏览器文字宽度测量上限（题面硬约束） */
export const MAX_MEASUREMENTS_PER_CHECK = 42;
/** 去重后不同符号串数量：3 个区域 × 11 个重复档 */
export const UNIQUE_STRING_COUNT = 3 * 11;

export const AREA_NAMES = ['车站入口', '换乘通道', '服务柜台'] as const;
export type AreaIndex = 0 | 1 | 2;
export type SlotWidth = 90 | 143;

export interface BatchCard {
  /** 牌号 S001..S120 */
  id: string;
  /** 0-based 序号 */
  index: number;
  area: AreaIndex;
  areaName: string;
  /** 符号重复次数 3..13 */
  units: number;
  /** 本牌槽宽（CSS px）：90 或 143 */
  slotWidth: SlotWidth;
  /** 首枚 PUA 符号码位，如 U+E100 / U+E300 / U+E500 */
  codepoint: string;
  /** 单个 PUA 符号字符 */
  glyphChar: string;
  /** 本牌实际参与制版比较的符号串（成形字号 24px） */
  text: string;
}

const puaChar = (area: number): string => String.fromCharCode(0xe100 + 0x200 * area);
const codepointLabel = (area: number): string =>
  'U+' + (0xe100 + 0x200 * area).toString(16).toUpperCase().padStart(4, '0');

export const BATCH_CARDS: readonly BatchCard[] = Array.from({ length: BATCH_SIZE }, (_, i) => {
  const area = (i % 3) as AreaIndex;
  const units = (i % 11) + 3;
  const slotWidth = (i % 4 === 0 ? 143 : 90) as SlotWidth;
  const glyphChar = puaChar(area);
  return {
    id: `S${String(i + 1).padStart(3, '0')}`,
    index: i,
    area,
    areaName: AREA_NAMES[area],
    units,
    slotWidth,
    codepoint: codepointLabel(area),
    glyphChar,
    text: glyphChar.repeat(units),
  };
});

export interface UniqueStringKey {
  /** 缓存键 "<area>-<units>" */
  key: string;
  area: AreaIndex;
  units: number;
  codepoint: string;
  text: string;
}

/** 33 种去重符号串（测量只允许对这些串各发起一次浏览器测量） */
export const UNIQUE_STRINGS: readonly UniqueStringKey[] = (() => {
  const out: UniqueStringKey[] = [];
  for (let area = 0; area < 3; area += 1) {
    for (let units = 3; units <= 13; units += 1) {
      out.push({
        key: `${area}-${units}`,
        area: area as AreaIndex,
        units,
        codepoint: codepointLabel(area),
        text: puaChar(area).repeat(units),
      });
    }
  }
  return out;
})();

export const uniqueKeyOf = (area: number, units: number): string => `${area}-${units}`;

export interface WidthDecision {
  /** 参与判定的宽度（浏览器实测，保留 3 位小数） */
  widthPx: number;
  /** 严格大于槽宽才判定超宽 */
  over: boolean;
  /** 与槽宽恰好相等（等宽可用的边界） */
  equal: boolean;
  /** 可用于制版：不超宽（含恰好等宽） */
  usable: boolean;
  /** 超出量（px），未超为 0 */
  excessPx: number;
}

/**
 * 按题面口径判定。比较使用浏览器实测宽度的千分位取整值；
 * 目标 Chromium 中这些串在 24px 下返回整数前进宽，边界为精确等宽。
 */
export function decideWidth(widthPx: number, slotWidth: number): WidthDecision {
  const rounded = Math.round(widthPx * 1000) / 1000;
  const over = rounded > slotWidth;
  const equal = rounded === slotWidth;
  return {
    widthPx: rounded,
    over,
    equal,
    usable: !over,
    excessPx: over ? Math.round((rounded - slotWidth) * 1000) / 1000 : 0,
  };
}

/** 单次材料读取记录（字形文件 / 尺寸资料各次读取都要留痕） */
export interface MaterialReadRecord {
  seq: number;
  kind: 'width-table' | 'glyph-font';
  edition: Edition;
  /** 资源 URL（相对路径或绝对） */
  url: string;
  /** 文件名，如 A-full.woff2 / widths-A.json */
  file: string;
  status: 'ok' | 'error';
  /** 响应体字节（Resource Timing encodedBodySize / arrayBuffer 长度） */
  bytes: number | null;
  /** 本次读取耗时 ms（缓存复用时为 0 或 null） */
  durationMs: number | null;
  /** 是否命中本页会话缓存、未重新发起网络读取 */
  cached: boolean;
  /** 补充说明（码位覆盖、族名等） */
  detail: string;
  /** 相对本次检查起点的完成时刻（performance.now 差值，ms） */
  atMs: number;
}

export interface CardWidthRow extends BatchCard {
  /** 浏览器实测宽度（千分位） */
  measuredWidthPx: number;
  /** measureText 原始返回值 */
  rawWidthPx: number;
  over: boolean;
  equal: boolean;
  usable: boolean;
  excessPx: number;
}

export interface CommitEvent {
  seq: number;
  edition: Edition;
  atIso: string;
  waitMs: number;
  overCount: number;
  measurementCalls: number;
  /** 该次定稿是否来自页面内重新检查（A→B→A 时区分） */
  runIndex: number;
}

export interface ListArtifact {
  schema: 'overwidth-list/v1';
  edition: Edition;
  /** 本次检查是该版第几次（冷开 A=1，回到 A=2） */
  runIndex: number;
  title: string;
  fontSizePx: number;
  fontFamily: string;
  fontUrl: string;
  fontFile: string;
  widthTableUrl: string;
  widthTableFile: string;
  generatedAtIso: string;
  runStartedAtIso: string;
  /** 从本次检查启动到名单定稿提交的等待 ms（出名单等待） */
  waitMs: number;
  /** 字形加载 + document.fonts.ready + 双 rAF 成形等待 ms */
  fontReadyWaitMs: number;
  /** 本次检查引擎实际发起的 measureText 次数（= 去重串数 33） */
  measurementCalls: number;
  maxMeasurementBudget: number;
  budgetPass: boolean;
  uniqueStringCount: number;
  cardCount: number;
  /** 120 张牌中通过去重宽度映射复用结果的次数（120 - 33） */
  repeatedCardLookups: number;
  /** 各次字形/尺寸资料读取记录 */
  reads: MaterialReadRecord[];
  /** key "<area>-<units>" -> 浏览器实测宽度 px */
  widths: Record<string, number>;
  /** 随题尺寸资料表原始内容（供校对留档，不参与判定） */
  tableReference: Record<string, number>;
  /** 120 行逐牌结果 */
  rows: CardWidthRow[];
  /** 超宽行（按牌号排序） */
  overRows: CardWidthRow[];
  /** 可直接制版的超宽牌号名单 */
  overIds: string[];
  /** 恰好等宽、按题意仍可用的牌号 */
  equalUsableIds: string[];
  summary: {
    overCount: number;
    usableCount: number;
    equalCount: number;
    overBySlot: Record<string, number>;
    maxWidthPx: number;
  };
  conditions: {
    viewportWidth: number;
    viewportHeight: number;
    devicePixelRatio: number;
    userAgent: string;
    /** 由核验 harness 经 init script 注入的 CDP 条件（手工打开时为 null） */
    cdp: { cpuRate: number | null; downloadKiBps: number | null; rttMs: number | null; bFontExtraDelayMs: number | null };
  };
}

export interface EditionRunState {
  phase: 'idle' | 'reading-materials' | 'shaping-glyphs' | 'measuring' | 'committing' | 'ready' | 'error';
  message: string;
  waitMs: number;
  measurementCalls: number;
  error: string | null;
  startedAtPerf: number | null;
  committedAtPerf: number | null;
}

export interface EngineSnapshot {
  selectedEdition: Edition;
  runs: Record<Edition, EditionRunState>;
  lists: Record<Edition, ListArtifact | null>;
  commits: CommitEvent[];
  /** 最近一次检查的读取记录（面板直接展示） */
  lastReads: MaterialReadRecord[];
  lastRunEdition: Edition | null;
}

/** 把定稿名单导出为制版用 CSV（含 BOM，Excel 直接打开不乱码） */
export function artifactToCsv(a: ListArtifact): string {
  const header = ['牌号', '版次', '区域序号', '区域名称', '符号重复档', '符号码位', '槽宽px', '浏览器实测字宽px', '判定', '超出px'];
  const lines = [header.join(',')];
  for (const r of a.rows) {
    const verdict = r.over ? '超宽' : r.equal ? '恰好等宽可用' : '可用';
    lines.push(
      [r.id, a.edition, r.area, r.areaName, r.units, r.codepoint, r.slotWidth, r.measuredWidthPx, verdict, r.excessPx]
        .map((v) => String(v).replace(/"/g, '""'))
        .join(','),
    );
  }
  return '﻿' + lines.join('\r\n');
}

/** 制版名单的纯名单文本（每行一个牌号，便于贴进制版工单） */
export function artifactToPlateText(a: ListArtifact): string {
  return [
    `# ${a.edition} 版 24px 窄板超宽名单（共 ${a.overIds.length} 张，生成于 ${a.generatedAtIso}）`,
    ...a.overIds,
  ].join('\n');
}
