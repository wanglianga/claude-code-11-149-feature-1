/**
 * 自动着色专用确定性场景（与 UI 演示、核验、vitest 共用同一份步骤）。
 *
 * 所有样例图都由「基础分割」生成（splitRegionByPolyline 事务 + 精确有理坐标），
 * 邻接关系从不预置——一律由 buildAdjacency 经 buildEdgeTable 的真实正长度共边导出。
 *
 *  - 三竖条路径 R-S1-R-S2-R-S3：当前红/蓝/绿，K=3 无锁，
 *    保旧=3 色改 0，省色=红/蓝/红 2 色改 1，目录顺序红蓝绿时裁决向量唯一；
 *  - 三邻接环（三角形）：两两共正长度边，K=2 完整穷尽确无解，K=3 可着色；
 *  - 中心相交四区：对角线两区只共中心顶点、不共正长度边，不要求异色（K=2 棋盘格可行）；
 *  - 重复 RGB 目录项：身份不同但 RGB 相同的项被折叠为同一色位，不能规避邻接；
 *  - 锁色 / 未着色 / 预算停语义。
 */
import { R } from './rat';
import { pt } from './geom';
import { createInitialProject } from './project';
import { splitRegionByPolyline, type OpResult } from './ops';
import { syncEdgeRegistry, validateDoc, rebuildAndVerify } from './topology';
import { type ProjectDoc, type Region } from './model';
import type { ColorCatalogEntry, CurrentColorMap } from './coloring';

// 题目示例使用的不透明 RGB（目录顺序：红、蓝、绿、…）
export const RGB_RED = '#e03131';
export const RGB_BLUE = '#1c7ed6';
export const RGB_GREEN = '#2f9e44';
export const RGB_AMBER = '#f08c00';
export const RGB_PURPLE = '#7048e8';

export const PATH_REGION_IDS = ['R-S1', 'R-S2', 'R-S3'] as const;

/** 有序不透明 RGB 目录（身份区分；默认每项 RGB 唯一）。 */
export function defaultCatalog(): ColorCatalogEntry[] {
  return [
    { id: 'C-RED', rgb: RGB_RED, label: '红' },
    { id: 'C-BLUE', rgb: RGB_BLUE, label: '蓝' },
    { id: 'C-GREEN', rgb: RGB_GREEN, label: '绿' },
    { id: 'C-AMBER', rgb: RGB_AMBER, label: '橙' },
    { id: 'C-PURPLE', rgb: RGB_PURPLE, label: '紫' },
  ];
}

function mustOk(res: OpResult, label: string): ProjectDoc {
  if (!res.ok) throw new Error(`${label} 失败：${res.error.message}`);
  return res.doc;
}

/** 直接设置区域当前颜色（仅场景构造用，不产生事务日志）。 */
export function setRegionColors(doc: ProjectDoc, rgbById: Record<string, string>): ProjectDoc {
  for (const r of doc.regions) {
    if (rgbById[r.id] !== undefined) r.color = rgbById[r.id];
  }
  return doc;
}

/** 三竖条路径：3×1 域，x=1、x=2 两条竖切，R-S1—R-S2—R-S3 路径邻接。 */
export function buildThreeStripePath(): ProjectDoc {
  let doc = createInitialProject({
    id: 'proj-color-path',
    name: '着色样例·三竖条路径',
    width: R(3),
    height: R(1),
    now: '2026-01-01T00:00:00.000Z',
  });
  doc = mustOk(
    splitRegionByPolyline(doc, {
      opId: 'OP-COLOR-PATH-C1',
      source: 'color-scenario',
      regionId: 'R-DOMAIN',
      points: [pt(R(1), R(0)), pt(R(1), R(1))],
      ids: { a: 'V-CP-B1', b: 'V-CP-T1', regionFirst: 'R-REST1', regionSecond: PATH_REGION_IDS[0] },
    }),
    '路径首切',
  );
  doc = mustOk(
    splitRegionByPolyline(doc, {
      opId: 'OP-COLOR-PATH-C2',
      source: 'color-scenario',
      regionId: 'R-REST1',
      points: [pt(R(2), R(0)), pt(R(2), R(1))],
      ids: { a: 'V-CP-B2', b: 'V-CP-T2', regionFirst: PATH_REGION_IDS[2], regionSecond: PATH_REGION_IDS[1] },
    }),
    '路径次切',
  );
  // 当前颜色：红、蓝、绿（与目录顺序一致）
  setRegionColors(doc, {
    [PATH_REGION_IDS[0]]: RGB_RED,
    [PATH_REGION_IDS[1]]: RGB_BLUE,
    [PATH_REGION_IDS[2]]: RGB_GREEN,
  });
  return doc;
}

/** 路径样例的当前颜色映射（全部已着色）。 */
export function pathCurrentColors(doc: ProjectDoc): CurrentColorMap {
  const cur: CurrentColorMap = {};
  for (const r of doc.regions) cur[r.id] = r.color;
  return cur;
}

/**
 * 三邻接环（三角形）：2×2 域先竖切 x=1，再把右半在 y=1 横切，
 * 最终三个区域两两共享正长度边（A-B、A-C 经竖边两段，B-C 经横边）。
 */
export function buildTriangleRegions(): ProjectDoc {
  let doc = createInitialProject({
    id: 'proj-color-triangle',
    name: '着色样例·三邻接环',
    width: R(2),
    height: R(2),
    now: '2026-01-01T00:00:00.000Z',
  });
  doc = mustOk(
    splitRegionByPolyline(doc, {
      opId: 'OP-COLOR-TRI-C1',
      source: 'color-scenario',
      regionId: 'R-DOMAIN',
      points: [pt(R(1), R(0)), pt(R(1), R(2))],
      ids: { a: 'V-CT-B', b: 'V-CT-T', regionFirst: 'R-T-REST', regionSecond: 'R-T-A' },
    }),
    '三角竖切',
  );
  doc = mustOk(
    splitRegionByPolyline(doc, {
      opId: 'OP-COLOR-TRI-C2',
      source: 'color-scenario',
      regionId: 'R-T-REST',
      points: [pt(R(1), R(1)), pt(R(2), R(1))],
      ids: { a: 'V-CT-C', b: 'V-CT-R', regionFirst: 'R-T-C', regionSecond: 'R-T-B' },
    }),
    '三角横切',
  );
  setRegionColors(doc, { 'R-T-A': RGB_RED, 'R-T-B': RGB_BLUE, 'R-T-C': RGB_GREEN });
  return doc;
}

/**
 * 中心相交四区：2×2 域四象限共享唯一中心顶点 V-Q-C。
 * 对角线两区（SW/NE、SE/NW）只共顶点、不共正长度边 → 不构成邻接、不要求异色。
 *
 * 说明：本工作台的切分事务要求切端点落在边内部（不允许两条切边止于同一已有顶点），
 * 因此四叉交汇图按模型不变量直接构造为合法 ProjectDoc，再经 rebuildAndVerify 全量校验；
 * 邻接仍然只由 buildEdgeTable 的真实共边导出，绝不预置邻接表。
 */
export function buildFourRegionPinwheel(): ProjectDoc {
  const base = createInitialProject({
    id: 'proj-color-pinwheel',
    name: '着色样例·中心四区只共点',
    width: R(2),
    height: R(2),
    cornerIds: ['V-Q-BL', 'V-Q-BR', 'V-Q-TR', 'V-Q-TL'],
    now: '2026-01-01T00:00:00.000Z',
  });
  const doc: ProjectDoc = {
    ...base,
    vertices: {
      ...base.vertices,
      'V-Q-BM': { id: 'V-Q-BM', x: R(1), y: R(0), kind: 'boundary', note: '底边中点' },
      'V-Q-RM': { id: 'V-Q-RM', x: R(2), y: R(1), kind: 'boundary', note: '右边中点' },
      'V-Q-TM': { id: 'V-Q-TM', x: R(1), y: R(2), kind: 'boundary', note: '顶边中点' },
      'V-Q-LM': { id: 'V-Q-LM', x: R(0), y: R(1), kind: 'boundary', note: '左边中点' },
      'V-Q-C': { id: 'V-Q-C', x: R(1), y: R(1), kind: 'interior', note: '四区唯一交汇中心顶点' },
    },
    regions: [],
  };
  const mk = (id: string, name: string, ring: string[]): Region => ({
    id,
    name,
    color: RGB_RED,
    ring,
    lineage: { bornBy: 'split', note: '中心四区样例：按模型不变量直接构造，邻接由共边表导出' },
  });
  doc.regions = [
    mk('R-Q-SW', '西南区', ['V-Q-BL', 'V-Q-BM', 'V-Q-C', 'V-Q-LM']),
    mk('R-Q-SE', '东南区', ['V-Q-BM', 'V-Q-BR', 'V-Q-RM', 'V-Q-C']),
    mk('R-Q-NE', '东北区', ['V-Q-C', 'V-Q-RM', 'V-Q-TR', 'V-Q-TM']),
    mk('R-Q-NW', '西北区', ['V-Q-LM', 'V-Q-C', 'V-Q-TM', 'V-Q-TL']),
  ];
  const rebuilt = rebuildAndVerify(doc);
  if (!rebuilt.report.ok) {
    throw new Error(`中心四区样例构造未通过校验：${rebuilt.report.errors.join('；')}`);
  }
  syncEdgeRegistry(doc);
  if (!validateDoc(doc, true).ok) throw new Error('中心四区样例探针校验失败');
  return doc;
}

/** 含重复 RGB 项的目录：C-RED 与 C-RED-DUP 身份不同但 RGB 完全相同。 */
export function duplicateRgbCatalog(): ColorCatalogEntry[] {
  return [
    { id: 'C-RED', rgb: RGB_RED, label: '红' },
    { id: 'C-RED-DUP', rgb: RGB_RED, label: '红（重复身份）' },
    { id: 'C-BLUE', rgb: RGB_BLUE, label: '蓝' },
    { id: 'C-GREEN', rgb: RGB_GREEN, label: '绿' },
  ];
}

/** 六竖条长路径（用于预算停：足够多的回溯分支）。 */
export function buildSixStripePath(): ProjectDoc {
  let doc = createInitialProject({
    id: 'proj-color-path6',
    name: '着色样例·六竖条长路径',
    width: R(6),
    height: R(1),
    now: '2026-01-01T00:00:00.000Z',
  });
  // 第 i 切在 x=i：左出 R-P6-i，右余为 R-P6-REST-i（最后一刀切出 R-P6-6）
  let rest = 'R-DOMAIN';
  for (let i = 1; i <= 5; i++) {
    const left = `R-P6-${i}`;
    const right = i === 5 ? 'R-P6-6' : `R-P6-REST-${i}`;
    doc = mustOk(
      splitRegionByPolyline(doc, {
        opId: `OP-COLOR-P6-C${i}`,
        source: 'color-scenario',
        regionId: rest,
        points: [pt(R(i), R(0)), pt(R(i), R(1))],
        ids: { a: `V-P6-B${i}`, b: `V-P6-T${i}`, regionFirst: right, regionSecond: left },
      }),
      `六竖条第 ${i} 切`,
    );
    rest = right;
  }
  return doc;
}
