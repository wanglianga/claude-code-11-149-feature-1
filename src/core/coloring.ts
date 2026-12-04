/**
 * 分区自动着色（图着色）核心。
 *
 * 事实来源与边界：
 *  - 邻接图直接由 buildEdgeTable 的「基础共享边」重建，不依赖任何标签/名称/简化几何；
 *  - 两区域只有共享「正长度」边才算相邻（内边 uses.length===2 且 lengthSq>0）；
 *    仅共顶点（如中心相交的四区）不产生邻接边，因此不要求不同色；
 *  - 颜色只能来自用户给定的「有序不透明 RGB 目录」；目录项按身份（entryId）区分，
 *    但 RGB 完全相同的项在同一份方案里不得同时当作两种颜色规避邻接
 *    （重复 RGB 被折叠为同一个有效色位，邻接约束按 RGB 判定）。
 *
 * 目标（应用只选一个主准则，使用者不必先决策算法）：
 *  - 'economy' 省色优先：先用色种数最少，同级再让已着色区改动最少；
 *  - 'preserve' 保旧优先：先让已着色区改动最少，同级再少用色。
 *  同级一律按「稳定区号的色索引向量」字典序裁决，保证任何机器上结果一致。
 *
 * 穷尽性：回溯 + 约束传播完整枚举，只有搜完全部候选才宣称「最优」或「不可着色」；
 * 传入节点预算时若预算耗尽，只返回已完整验证可行的候选与明确的未完范围，
 * 绝不把部分搜索结果包装成最优/无解结论。
 */
import { buildEdgeTable, type EdgeTableEntry } from './topology';
import type { ProjectDoc } from './model';

// ---------------------------------------------------------------------------
// 颜色目录
// ---------------------------------------------------------------------------

export interface ColorCatalogEntry {
  /** 稳定身份（目录项按身份区分；同 RGB 不同身份仍是两个目录项） */
  id: string;
  /** 不透明 RGB，规范为小写 "#rrggbb"（7 位十六进制，无 alpha） */
  rgb: string;
  label?: string;
}

export interface RgbDuplicate {
  rgb: string;
  entryIds: string[];
}

/** 把任意 #rgb / #rrggbb / rgb(r,g,b) 规范为小写不透明 "#rrggbb"；不合法抛错。 */
export function normalizeOpaqueRgb(input: string): string {
  const s = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/;
  if (hex.test(s)) {
    let h = s.slice(1);
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    return `#${h}`;
  }
  const m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(s);
  if (m) {
    const ch = [m[1], m[2], m[3]].map((x) => {
      const v = Number(x);
      if (v < 0 || v > 255) throw new Error(`RGB 分量超出 0..255：${input}`);
      return v.toString(16).padStart(2, '0');
    });
    return `#${ch.join('')}`;
  }
  throw new Error(`不是不透明 RGB 颜色（仅支持 #rrggbb/#rgb/rgb(r,g,b)）：${input}`);
}

/**
 * 校验目录：身份唯一、RGB 不透明合法；返回规范目录与重复 RGB 分组。
 * 重复 RGB 不报错（合法目录允许身份不同但同色的项），但搜索时会被折叠为同一色位。
 */
export function validateCatalog(entries: ColorCatalogEntry[]): {
  catalog: ColorCatalogEntry[];
  duplicates: RgbDuplicate[];
} {
  if (entries.length === 0) throw new Error('颜色目录为空：至少需要一个不透明 RGB 目录项');
  const seenId = new Set<string>();
  const catalog: ColorCatalogEntry[] = [];
  for (const e of entries) {
    if (!e.id || seenId.has(e.id)) throw new Error(`目录项身份缺失或重复：${e.id ?? '(空)'}`);
    seenId.add(e.id);
    catalog.push({ id: e.id, rgb: normalizeOpaqueRgb(e.rgb), label: e.label });
  }
  const byRgb = new Map<string, string[]>();
  for (const e of catalog) {
    const list = byRgb.get(e.rgb) ?? [];
    list.push(e.id);
    byRgb.set(e.rgb, list);
  }
  const duplicates: RgbDuplicate[] = [...byRgb.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([rgb, entryIds]) => ({ rgb, entryIds: [...entryIds].sort() }))
    .sort((a, b) => (a.rgb < b.rgb ? -1 : 1));
  return { catalog, duplicates };
}

// ---------------------------------------------------------------------------
// 邻接图（基础共享边，仅正长度）
// ---------------------------------------------------------------------------

export interface AdjacencyEdge {
  a: string;
  b: string;
  /** 该邻接关系依据的全部共享边（正长度） */
  edgeKeys: string[];
  edgeIds: string[];
}

export interface RegionAdjacency {
  /** 稳定区域 id，按字典序排列（裁决向量的区号顺序） */
  regionIds: string[];
  /** 无序邻接边，按 "a|b" 字典序排列；仅共顶点不在其中 */
  edges: AdjacencyEdge[];
  /** regionId -> 邻区 id 集合（正长度共边） */
  neighbors: Record<string, Set<string>>;
  /** regionId -> 与每个邻区共享的边证据（key/edgeId） */
  evidence: Record<string, Record<string, { edgeKeys: string[]; edgeIds: string[] }>>;
  /** 仅共顶点（不构成邻接）的区域对，供 UI 解释「为什么不要求异色」 */
  pointOnlyPairs: Array<{ a: string; b: string; vertexIds: string[] }>;
}

/**
 * 由基础共享边地图重建邻接。
 * 内边（uses.length===2）且 lengthSq>0：两侧区域相邻；
 * 仅在某个顶点相遇、没有正长度共边的区域对记入 pointOnlyPairs。
 */
export function buildAdjacency(doc: ProjectDoc): RegionAdjacency {
  const table = buildEdgeTable(doc);
  const regionIds = doc.regions.map((r) => r.id).sort();
  const neighbors: Record<string, Set<string>> = {};
  const evidence: Record<string, Record<string, { edgeKeys: string[]; edgeIds: string[] }>> = {};
  for (const id of regionIds) {
    neighbors[id] = new Set<string>();
    evidence[id] = {};
  }

  const pairMap = new Map<string, AdjacencyEdge>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const addEvidence = (a: string, b: string, entry: EdgeTableEntry) => {
    if (!evidence[a][b]) evidence[a][b] = { edgeKeys: [], edgeIds: [] };
    if (!evidence[b][a]) evidence[b][a] = { edgeKeys: [], edgeIds: [] };
    evidence[a][b].edgeKeys.push(entry.key);
    evidence[b][a].edgeKeys.push(entry.key);
    if (entry.edgeId) {
      evidence[a][b].edgeIds.push(entry.edgeId);
      evidence[b][a].edgeIds.push(entry.edgeId);
    }
  };

  for (const entry of table) {
    if (entry.uses.length !== 2) continue; // 外边仅邻一区
    if (entry.lengthSq.isZero()) continue; // 零长边不算相邻（理论上校验器已排除，双保险）
    const [u1, u2] = entry.uses;
    if (u1.regionId === u2.regionId) continue;
    const a = u1.regionId < u2.regionId ? u1.regionId : u2.regionId;
    const b = u1.regionId < u2.regionId ? u2.regionId : u1.regionId;
    neighbors[a].add(b);
    neighbors[b].add(a);
    addEvidence(u1.regionId, u2.regionId, entry);
    const pk = pairKey(a, b);
    let rec = pairMap.get(pk);
    if (!rec) {
      rec = { a, b, edgeKeys: [], edgeIds: [] };
      pairMap.set(pk, rec);
    }
    rec.edgeKeys.push(entry.key);
    if (entry.edgeId) rec.edgeIds.push(entry.edgeId);
  }

  const edges = [...pairMap.values()]
    .map((e) => ({
      ...e,
      edgeKeys: [...e.edgeKeys].sort(),
      edgeIds: [...e.edgeIds].sort(),
    }))
    .sort((e1, e2) => (e1.a === e2.a ? (e1.b < e2.b ? -1 : 1) : e1.a < e2.a ? -1 : 1));

  // 仅共顶点的区域对：收集每个顶点上的区域集合，两两组合，剔除已有正长度共边者
  const pointOnly = new Map<string, Set<string>>();
  const atVertex = new Map<string, Set<string>>();
  for (const entry of table) {
    for (const vid of [entry.aId, entry.bId]) {
      const set = atVertex.get(vid) ?? new Set<string>();
      for (const u of entry.uses) set.add(u.regionId);
      atVertex.set(vid, set);
    }
  }
  for (const [vid, ids] of atVertex) {
    const arr = [...ids].sort();
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i];
        const b = arr[j];
        if (neighbors[a]?.has(b)) continue; // 已有正长度共边，不属于“仅共点”
        const pk = pairKey(a, b);
        const vset = pointOnly.get(pk) ?? new Set<string>();
        vset.add(vid);
        pointOnly.set(pk, vset);
      }
    }
  }
  const pointOnlyPairs = [...pointOnly.entries()]
    .map(([pk, vertexIds]) => {
      const [a, b] = pk.split('|');
      return { a, b, vertexIds: [...vertexIds].sort() };
    })
    .sort((x, y) => (x.a === y.a ? (x.b < y.b ? -1 : 1) : x.a < y.a ? -1 : 1));

  return { regionIds, edges, neighbors, evidence, pointOnlyPairs };
}

// ---------------------------------------------------------------------------
// 着色规格 / 现状
// ---------------------------------------------------------------------------

export type ColoringObjective = 'economy' | 'preserve';

export interface ColoringSpec {
  /** 有序不透明 RGB 目录（身份区分；重复 RGB 由引擎折叠） */
  catalog: ColorCatalogEntry[];
  /** 最大可用「色数」K（按不同 RGB 计），1..catalog 去重后色位数 */
  maxColors: number;
  /** 主准则：应用默认选定一个，不要求使用者先决策算法 */
  objective: ColoringObjective;
  /** 锁定：regionId -> 目录项 id（必须保留；未着色区也可显式加锁） */
  locks: Record<string, string>;
  /** 回溯节点预算（>0）；默认不限。预算停只给完整可行候选与未完范围 */
  nodeBudget?: number;
}

/** 区域当前颜色状态；null = 未着色（单独状态，不计入改色基准）。 */
export type CurrentColorMap = Record<string, string | null>;

export interface ColoringViolation {
  kind: 'conflict' | 'lock-broken' | 'uncolored' | 'out-of-catalog' | 'duplicate-rgb' | 'k-exceeded';
  message: string;
  regionId?: string;
  regionId2?: string;
  edgeKeys?: string[];
}

export interface ColoringCandidate {
  /** 完整着色：每个区域一个目录项 id（无留白） */
  assignment: Record<string, string>;
  /** regionId -> 规范 RGB */
  rgbOf: Record<string, string>;
  /** 实际使用的不同 RGB 数（色种数） */
  usedColorCount: number;
  /** 使用到的目录项 id（按目录顺序） */
  usedEntryIds: string[];
  /** 相对当前已着色区发生改动的区域（未着色区首次赋色不计改色） */
  changedRegions: Array<{ regionId: string; fromRgb: string; toRgb: string; toEntryId: string }>;
  /** 改色区数量 */
  changeCount: number;
  /** 稳定区号（字典序）的「色索引向量」：每区取其 RGB 在去重色位中的索引 */
  decisionVector: number[];
  /** 该候选相对主准则的层级说明（候选页展示用） */
  reasons: string[];
}

export interface ColoringSearchResult {
  status: 'optimal' | 'unsat' | 'budget-exhausted' | 'invalid-spec';
  objective: ColoringObjective;
  /** 完整穷尽后最优/选定的候选（budget-exhausted 时为已找到的最佳完整可行候选，可能为 null） */
  best: ColoringCandidate | null;
  /** 完整可行候选总数（完整穷尽时即全量；预算停时为预算内找到的数量） */
  feasibleCount: number;
  /** 实际回溯节点数 */
  nodesVisited: number;
  /** 完整穷尽标记：只有 true 才允许宣称最优或不可着色 */
  exhaustive: boolean;
  /** 规格/现状本身的硬错误（如锁色不在目录、K 非法、目录重复 RGB 不足以区分锁邻区） */
  specErrors: string[];
  /** 预算停时的未完范围说明（完整穷尽时为空） */
  unfinished: string[];
  /** 邻接摘要，供 UI 展示邻接证据 */
  adjacency: RegionAdjacency;
  /** 目录重复 RGB 分组（提示身份不同但同色的项被折叠） */
  duplicateRgb: RgbDuplicate[];
}

// ---------------------------------------------------------------------------
// 规格校验
// ---------------------------------------------------------------------------

function validateSpec(
  spec: ColoringSpec,
  adj: RegionAdjacency,
  current: CurrentColorMap,
  catalog: ColorCatalogEntry[],
  distinctRgbs: string[],
): string[] {
  const errors: string[] = [];
  const entryById = new Map(catalog.map((e) => [e.id, e]));
  if (!Number.isInteger(spec.maxColors) || spec.maxColors < 1) {
    errors.push(`最大可用色数 K 必须是 ≥1 的整数，当前 ${String(spec.maxColors)}`);
  }
  if (spec.maxColors > distinctRgbs.length) {
    errors.push(`K=${spec.maxColors} 超过目录去重后的不同 RGB 色位数 ${distinctRgbs.length}（重复 RGB 不能当作更多颜色）`);
  }
  if (spec.nodeBudget !== undefined && (!Number.isInteger(spec.nodeBudget) || spec.nodeBudget <= 0)) {
    errors.push('nodeBudget 必须是正整数');
  }
  for (const rid of Object.keys(spec.locks)) {
    if (!adj.regionIds.includes(rid)) errors.push(`锁色区域不存在：${rid}`);
    const entryId = spec.locks[rid];
    const entry = entryById.get(entryId);
    if (!entry) {
      errors.push(`区域 ${rid} 的锁色目录项不在目录中：${entryId}`);
      continue;
    }
    // 锁的 RGB 若超出 K 个色位（按目录顺序取前 K 个不同 RGB），硬错误
    const slot = distinctRgbs.indexOf(entry.rgb);
    if (slot >= spec.maxColors) {
      errors.push(`区域 ${rid} 锁定的 ${entry.rgb}（${entryId}）排在第 ${slot + 1} 个不同 RGB，超出 K=${spec.maxColors}，锁无法保留`);
    }
  }
  // 两把锁若落在相邻区且 RGB 相同，直接矛盾（同 RGB 不能区分邻区）
  const locked = Object.entries(spec.locks);
  for (let i = 0; i < locked.length; i++) {
    for (let j = i + 1; j < locked.length; j++) {
      const [ra, ea] = locked[i];
      const [rb, eb] = locked[j];
      if (adj.neighbors[ra]?.has(rb)) {
        const rgbA = entryById.get(ea)?.rgb;
        const rgbB = entryById.get(eb)?.rgb;
        if (rgbA && rgbB && rgbA === rgbB) {
          errors.push(`相邻区域 ${ra}、${rb} 被锁成同一 RGB ${rgbA}，邻接要求异色，规格无解`);
        }
      }
    }
  }
  for (const rid of adj.regionIds) {
    if (!(rid in current)) errors.push(`现状缺少区域 ${rid} 的颜色状态（应以 null 显式表示未着色）`);
  }
  return errors;
}

// ---------------------------------------------------------------------------
// 搜索
// ---------------------------------------------------------------------------

interface SearchContext {
  adj: RegionAdjacency;
  catalog: ColorCatalogEntry[];
  distinctRgbs: string[];
  rgbToSlot: Map<string, number>;
  entryByRgb: Map<string, ColorCatalogEntry>;
  entryById: Map<string, ColorCatalogEntry>;
  current: CurrentColorMap;
  locks: Record<string, string>;
  maxColors: number;
  objective: ColoringObjective;
  budget: number;
  nodesVisited: number;
  exhaustive: boolean;
  feasible: ColoringCandidate[];
  specErrors: string[];
}

function makeCandidate(ctx: SearchContext, assignEntry: string[]): ColoringCandidate {
  const { adj, catalog, distinctRgbs, rgbToSlot, entryById, current } = ctx;
  const assignment: Record<string, string> = {};
  const rgbOf: Record<string, string> = {};
  const usedRgb = new Set<string>();
  const usedEntryIds = new Set<string>();
  const changedRegions: ColoringCandidate['changedRegions'] = [];

  adj.regionIds.forEach((rid, idx) => {
    const entryId = assignEntry[idx];
    const entry = entryById.get(entryId)!;
    assignment[rid] = entryId;
    rgbOf[rid] = entry.rgb;
    usedRgb.add(entry.rgb);
    usedEntryIds.add(entryId);
    const cur = current[rid];
    // 未着色是单独状态：首次赋色不计改色基准
    if (cur !== null && cur !== undefined && cur !== entry.rgb) {
      changedRegions.push({ regionId: rid, fromRgb: cur, toRgb: entry.rgb, toEntryId: entryId });
    }
  });

  const decisionVector = adj.regionIds.map((rid) => rgbToSlot.get(rgbOf[rid])!);
  const usedColorCount = usedRgb.size;
  const changeCount = changedRegions.length;
  const reasons = [
    `实际用色 ${usedColorCount} 种（K=${ctx.maxColors}，目录去重色位 ${distinctRgbs.length} 个）`,
    `已着色区改动 ${changeCount} 个（未着色区首次赋色不计）`,
    `裁决向量（稳定区号色索引）=[${decisionVector.join(',')}]`,
  ];
  return {
    assignment,
    rgbOf,
    usedColorCount,
    usedEntryIds: [...usedEntryIds].sort((a, b) => {
      const ia = catalog.findIndex((e) => e.id === a);
      const ib = catalog.findIndex((e) => e.id === b);
      return ia - ib;
    }),
    changedRegions: changedRegions.sort((x, y) => (x.regionId < y.regionId ? -1 : 1)),
    changeCount,
    decisionVector,
    reasons,
  };
}

/** 主准则择优：economy=(色数, 改动, 向量)；preserve=(改动, 色数, 向量)；同级向量字典序。 */
function compareVector(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function betterCandidate(
  incoming: ColoringCandidate,
  best: ColoringCandidate | null,
  objective: ColoringObjective,
): boolean {
  if (!best) return true;
  if (objective === 'economy') {
    if (incoming.usedColorCount !== best.usedColorCount) return incoming.usedColorCount < best.usedColorCount;
    if (incoming.changeCount !== best.changeCount) return incoming.changeCount < best.changeCount;
  } else {
    if (incoming.changeCount !== best.changeCount) return incoming.changeCount < best.changeCount;
    if (incoming.usedColorCount !== best.usedColorCount) return incoming.usedColorCount < best.usedColorCount;
  }
  return compareVector(incoming.decisionVector, best.decisionVector) < 0;
}

/**
 * 完整穷尽回溯。
 * 域选择：MRV（当前可选色位最少的未着色区），平局取稳定 id 较小者；
 * 值顺序：目录去重色位顺序（保证先遇到字典序更小的裁决向量）；
 * 约束传播：每步剔除邻区已占用 RGB，并前置校验锁。
 */
function search(ctx: SearchContext): void {
  const { adj, distinctRgbs, entryByRgb, entryById, locks, maxColors } = ctx;
  const n = adj.regionIds.length;
  // assignSlot[i]：regionIds[i] 选定的色位（distinctRgbs 索引），-1 未着色
  const assignSlot = new Array<number>(n).fill(-1);
  const indexOf = new Map(adj.regionIds.map((id, i) => [id, i]));

  // 锁预填（锁的是目录项 -> 色位）
  for (const [rid, entryId] of Object.entries(locks)) {
    const rgb = entryById.get(entryId)!.rgb;
    assignSlot[indexOf.get(rid)!] = distinctRgbs.indexOf(rgb);
  }

  const allowedSlots = (i: number): number[] => {
    const rid = adj.regionIds[i];
    const lockEntry = locks[rid];
    if (lockEntry !== undefined) {
      const slot = distinctRgbs.indexOf(entryById.get(lockEntry)!.rgb);
      return [slot];
    }
    const used = new Set<number>();
    for (const nb of adj.neighbors[rid]) {
      const s = assignSlot[indexOf.get(nb)!];
      if (s >= 0) used.add(s);
    }
    const out: number[] = [];
    for (let s = 0; s < maxColors; s++) if (!used.has(s)) out.push(s);
    return out;
  };

  const recurse = (depth: number): boolean => {
    // 返回 false 表示预算耗尽，调用方应停止并保留 exhaustive=false
    if (depth === n) {
      const assignEntry = assignSlot.map((s) => entryByRgb.get(distinctRgbs[s])!.id);
      const cand = makeCandidate(ctx, assignEntry);
      ctx.feasible.push(cand);
      return true;
    }
    ctx.nodesVisited += 1;
    if (ctx.nodesVisited > ctx.budget) {
      ctx.exhaustive = false;
      return false;
    }
    // MRV 选域
    let pick = -1;
    let pickOptions: number[] = [];
    for (let i = 0; i < n; i++) {
      if (assignSlot[i] !== -1) continue;
      const opts = allowedSlots(i);
      if (opts.length === 0) return true; // 该分支死路，但搜索本身仍可穷尽其它分支
      if (pick === -1 || opts.length < pickOptions.length ||
        (opts.length === pickOptions.length && adj.regionIds[i] < adj.regionIds[pick])) {
        pick = i;
        pickOptions = opts;
      }
    }
    if (pick === -1) {
      // 全部已赋值（锁预填即可覆盖全部区域的情形）
      const assignEntry = assignSlot.map((s) => entryByRgb.get(distinctRgbs[s])!.id);
      ctx.feasible.push(makeCandidate(ctx, assignEntry));
      return true;
    }
    for (const slot of pickOptions) {
      assignSlot[pick] = slot;
      if (!recurse(depth + 1)) return false;
      assignSlot[pick] = -1;
    }
    return true;
  };

  // 初始死锁检测：两把锁相邻同色等已在 validateSpec 拦截；这里再跑传播
  ctx.exhaustive = recurse(0);
}

// ---------------------------------------------------------------------------
// 对外主入口
// ---------------------------------------------------------------------------

/**
 * 执行分区自动着色搜索。
 * @param doc    当前工程（仅取其基础共享边建邻接，不读标签）
 * @param spec   目录/K/锁/主准则/预算
 * @param current 各区当前 RGB（null=未着色）；默认取 doc.regions 的现状颜色
 */
export function solveColoring(
  doc: ProjectDoc,
  spec: ColoringSpec,
  current?: CurrentColorMap,
): ColoringSearchResult {
  const adj = buildAdjacency(doc);
  const cur: CurrentColorMap = {};
  for (const r of doc.regions) cur[r.id] = current ? (current[r.id] ?? null) : r.color;

  let catalog: ColorCatalogEntry[];
  let duplicateRgb: RgbDuplicate[];
  try {
    const v = validateCatalog(spec.catalog);
    catalog = v.catalog;
    duplicateRgb = v.duplicates;
  } catch (err) {
    return {
      status: 'invalid-spec',
      objective: spec.objective,
      best: null,
      feasibleCount: 0,
      nodesVisited: 0,
      exhaustive: false,
      specErrors: [(err as Error).message],
      unfinished: [],
      adjacency: adj,
      duplicateRgb: [],
    };
  }

  // 去重色位：按目录首次出现顺序保留不同 RGB（同 RGB 折叠为同一色位）
  const distinctRgbs: string[] = [];
  for (const e of catalog) if (!distinctRgbs.includes(e.rgb)) distinctRgbs.push(e.rgb);
  const rgbToSlot = new Map(distinctRgbs.map((rgb, i) => [rgb, i]));
  const entryByRgb = new Map<string, ColorCatalogEntry>();
  for (const e of catalog) if (!entryByRgb.has(e.rgb)) entryByRgb.set(e.rgb, e);
  const entryById = new Map(catalog.map((e) => [e.id, e]));

  const specErrors = validateSpec(spec, adj, cur, catalog, distinctRgbs);
  if (specErrors.length > 0) {
    return {
      status: 'invalid-spec',
      objective: spec.objective,
      best: null,
      feasibleCount: 0,
      nodesVisited: 0,
      exhaustive: false,
      specErrors,
      unfinished: [],
      adjacency: adj,
      duplicateRgb,
    };
  }

  const ctx: SearchContext = {
    adj,
    catalog,
    distinctRgbs,
    rgbToSlot,
    entryByRgb,
    entryById,
    current: cur,
    locks: spec.locks,
    maxColors: spec.maxColors,
    objective: spec.objective,
    budget: spec.nodeBudget ?? Number.MAX_SAFE_INTEGER,
    nodesVisited: 0,
    exhaustive: true,
    feasible: [],
    specErrors: [],
  };
  search(ctx);

  // 在全部完整可行候选中按主准则 + 稳定裁决向量选出唯一最优
  let best: ColoringCandidate | null = null;
  for (const c of ctx.feasible) {
    if (betterCandidate(c, best, spec.objective)) best = c;
  }

  if (!ctx.exhaustive) {
    return {
      status: 'budget-exhausted',
      objective: spec.objective,
      best,
      feasibleCount: ctx.feasible.length,
      nodesVisited: ctx.nodesVisited,
      exhaustive: false,
      specErrors: [],
      unfinished: [
        `回溯在第 ${ctx.nodesVisited} 个节点超过预算 ${spec.nodeBudget}，剩余分支未枚举；`,
        `已返回的候选均为完整验证可行方案（共 ${ctx.feasible.length} 个），但不宣称最优或不可着色；`,
        '未完范围：尚未访问的着色分支（提高 nodeBudget 后重跑可完整穷尽）。',
      ],
      adjacency: adj,
      duplicateRgb,
    };
  }

  if (best === null) {
    return {
      status: 'unsat',
      objective: spec.objective,
      best: null,
      feasibleCount: 0,
      nodesVisited: ctx.nodesVisited,
      exhaustive: true,
      specErrors: [],
      unfinished: [],
      adjacency: adj,
      duplicateRgb,
    };
  }

  return {
    status: 'optimal',
    objective: spec.objective,
    best,
    feasibleCount: ctx.feasible.length,
    nodesVisited: ctx.nodesVisited,
    exhaustive: true,
    specErrors: [],
    unfinished: [],
    adjacency: adj,
    duplicateRgb,
  };
}

// ---------------------------------------------------------------------------
// 独立重验：导出/确认前按真实共边重新核对异色、锁、色数、改动与无留白
// ---------------------------------------------------------------------------

export interface ReverifyReport {
  ok: boolean;
  violations: ColoringViolation[];
  usedColorCount: number;
  changeCount: number;
  regionCount: number;
  uncolored: string[];
  /** 实际违规的共边（相邻同色），供 UI 高亮 */
  conflictEdges: Array<{ a: string; b: string; edgeKeys: string[]; edgeIds: string[]; rgb: string }>;
}

/**
 * 独立重验一份候选（不依赖搜索过程）：
 * 每区必须有目录色、相邻异色（按 RGB）、锁全部保留、实际色数 ≤ K、无留白。
 */
export function reverifyColoring(
  doc: ProjectDoc,
  spec: ColoringSpec,
  assignment: Record<string, string>,
  current?: CurrentColorMap,
): ReverifyReport {
  const adj = buildAdjacency(doc);
  const cur: CurrentColorMap = {};
  for (const r of doc.regions) cur[r.id] = current ? (current[r.id] ?? null) : r.color;

  const { catalog } = validateCatalog(spec.catalog);
  const entryById = new Map(catalog.map((e) => [e.id, e]));
  const distinctRgbs: string[] = [];
  for (const e of catalog) if (!distinctRgbs.includes(e.rgb)) distinctRgbs.push(e.rgb);

  const violations: ColoringViolation[] = [];
  const uncolored: string[] = [];
  const rgbOf: Record<string, string> = {};
  const usedRgb = new Set<string>();

  for (const rid of adj.regionIds) {
    const entryId = assignment[rid];
    if (entryId === undefined) {
      uncolored.push(rid);
      violations.push({ kind: 'uncolored', message: `区域 ${rid} 留白未着色，合格方案不允许留白`, regionId: rid });
      continue;
    }
    const entry = entryById.get(entryId);
    if (!entry) {
      violations.push({ kind: 'out-of-catalog', message: `区域 ${rid} 使用了目录外色项 ${entryId}`, regionId: rid });
      continue;
    }
    rgbOf[rid] = entry.rgb;
    usedRgb.add(entry.rgb);
  }

  // 相邻异色（按 RGB；同 RGB 不同身份不能规避）
  const conflictEdges: ReverifyReport['conflictEdges'] = [];
  for (const e of adj.edges) {
    const ra = rgbOf[e.a];
    const rb = rgbOf[e.b];
    if (ra !== undefined && rb !== undefined && ra === rb) {
      conflictEdges.push({ a: e.a, b: e.b, edgeKeys: e.edgeKeys, edgeIds: e.edgeIds, rgb: ra });
      violations.push({
        kind: 'conflict',
        message: `相邻区域 ${e.a}、${e.b} 同色 ${ra}（共享正长度边 ${e.edgeKeys.join('、')}），邻接必须异色`,
        regionId: e.a,
        regionId2: e.b,
        edgeKeys: e.edgeKeys,
      });
    }
  }

  // 锁保留
  for (const [rid, entryId] of Object.entries(spec.locks)) {
    if (assignment[rid] !== undefined && assignment[rid] !== entryId) {
      violations.push({
        kind: 'lock-broken',
        message: `区域 ${rid} 的锁色 ${entryId} 未保留（实际 ${assignment[rid]}）`,
        regionId: rid,
      });
    }
  }

  // 色数 ≤ K
  if (usedRgb.size > spec.maxColors) {
    violations.push({
      kind: 'k-exceeded',
      message: `实际用色 ${usedRgb.size} 种超过 K=${spec.maxColors}`,
    });
  }

  // 改动统计（未着色首次赋色不计）
  let changeCount = 0;
  for (const rid of adj.regionIds) {
    const c = cur[rid];
    if (c !== null && c !== undefined && rgbOf[rid] !== undefined && c !== rgbOf[rid]) changeCount += 1;
  }

  return {
    ok: violations.length === 0,
    violations,
    usedColorCount: usedRgb.size,
    changeCount,
    regionCount: adj.regionIds.length,
    uncolored,
    conflictEdges,
  };
}

/** 仅检查当前文档现状（或给定 RGB 映射）相对真实共边的违规边，供手动预览高亮。 */
export function findConflicts(
  doc: ProjectDoc,
  rgbByRegion: Record<string, string>,
): ReverifyReport['conflictEdges'] {
  const adj = buildAdjacency(doc);
  const out: ReverifyReport['conflictEdges'] = [];
  for (const e of adj.edges) {
    const ra = rgbByRegion[e.a];
    const rb = rgbByRegion[e.b];
    if (ra !== undefined && rb !== undefined && ra === rb) {
      out.push({ a: e.a, b: e.b, edgeKeys: e.edgeKeys, edgeIds: e.edgeIds, rgb: ra });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 失效指纹：分区合并/新共享边使旧邻接与配色资格失效；调 RGB 不改身份需重核重复色
// ---------------------------------------------------------------------------

/**
 * 地图指纹：覆盖区域身份集合与全部正长度邻接（含依据的共享边键）。
 * 只在区域身份或邻接（切分/合并产生新共享边、区域增删）变化时改变；
 * 改名、拖点（顶点对不变）不改变指纹。指纹变化即旧候选不得回填新图。
 */
export function mapFingerprint(doc: ProjectDoc): string {
  const adj = buildAdjacency(doc);
  const parts: string[] = [`regions=${adj.regionIds.join(',')}`];
  for (const e of adj.edges) parts.push(`edge:${e.a}|${e.b}<=${e.edgeKeys.join('+')}`);
  for (const p of adj.pointOnlyPairs) parts.push(`point:${p.a}|${p.b}@${p.vertexIds.join('+')}`);
  return parts.join(';');
}

/** 目录指纹：身份 -> RGB。身份不变只改 RGB 时指纹变化，触发重复色重新核验。 */
export function catalogFingerprint(entries: ColorCatalogEntry[]): string {
  return [...entries]
    .map((e) => `${e.id}:${e.rgb}`)
    .sort()
    .join(';');
}

/** 规格指纹：目录 RGB + K + 锁 + 主准则；任一变化使旧搜索结果失效。 */
export function specFingerprint(spec: ColoringSpec): string {
  return [
    catalogFingerprint(spec.catalog),
    `K=${spec.maxColors}`,
    `obj=${spec.objective}`,
    `locks=${Object.entries(spec.locks)
      .map(([r, e]) => `${r}>${e}`)
      .sort()
      .join(',')}`,
  ].join('|');
}
