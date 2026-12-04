import { describe, it, expect } from 'vitest';
import {
  solveColoring,
  reverifyColoring,
  buildAdjacency,
  mapFingerprint,
  catalogFingerprint,
  findConflicts,
  type ColoringSpec,
} from '../src/core/coloring';
import { commitColoring } from '../src/core/ops';
import { exportColoring, buildColoringSvg } from '../src/core/color-export';
import {
  buildThreeStripePath,
  buildTriangleRegions,
  buildFourRegionPinwheel,
  buildSixStripePath,
  defaultCatalog,
  duplicateRgbCatalog,
  pathCurrentColors,
  RGB_RED,
  RGB_BLUE,
} from '../src/core/color-scenario';
import { splitRegionByPolyline } from '../src/core/ops';
import { pt } from '../src/core/geom';
import { R } from '../src/core/rat';

describe('自动着色引擎', () => {
  const catalog3 = defaultCatalog().slice(0, 3);

  it('邻接只认真实正长度共边：路径 2 边、三环 3 边、中心四区 4 边 + 2 对仅共点', () => {
    expect(buildAdjacency(buildThreeStripePath()).edges).toHaveLength(2);
    const tri = buildAdjacency(buildTriangleRegions());
    expect(tri.edges).toHaveLength(3);
    const pin = buildAdjacency(buildFourRegionPinwheel());
    expect(pin.edges).toHaveLength(4);
    expect(pin.pointOnlyPairs).toHaveLength(2);
    expect(pin.pointOnlyPairs.every((p) => p.vertexIds.includes('V-Q-C'))).toBe(true);
  });

  it('省色与保旧两个主准则给出题目规定结果，裁决向量确定', () => {
    const doc = buildThreeStripePath();
    const cur = pathCurrentColors(doc);
    const preserve = solveColoring(doc, { catalog: catalog3, maxColors: 3, objective: 'preserve', locks: {} }, cur);
    const economy = solveColoring(doc, { catalog: catalog3, maxColors: 3, objective: 'economy', locks: {} }, cur);
    expect(preserve.best!.usedColorCount).toBe(3);
    expect(preserve.best!.changeCount).toBe(0);
    expect(economy.best!.usedColorCount).toBe(2);
    expect(economy.best!.changeCount).toBe(1);
    expect(economy.best!.rgbOf['R-S3']).toBe(RGB_RED);
    expect(economy.best!.decisionVector).toEqual([0, 1, 0]);
  });

  it('稳定区号向量裁决：调换目录顺序后向量仍逐区确定且结果随目录优先级变化', () => {
    const doc = buildThreeStripePath();
    const reversed = [...catalog3].reverse();
    const r = solveColoring(doc, { catalog: reversed, maxColors: 2, objective: 'economy', locks: {} }, pathCurrentColors(doc));
    // 目录变为绿、蓝、红：色位 0=绿，路径 2 色方案应为 [0,1,0]
    expect(r.status).toBe('optimal');
    expect(r.best!.decisionVector).toEqual([0, 1, 0]);
    expect(r.best!.rgbOf['R-S1']).toBe(RGB_GREEN_HEX());
  });

  it('三邻接环 K=2 完整穷尽无解，K=3 可解', () => {
    const doc = buildTriangleRegions();
    const unsat = solveColoring(doc, { catalog: catalog3, maxColors: 2, objective: 'economy', locks: {} });
    expect(unsat.status).toBe('unsat');
    expect(unsat.exhaustive).toBe(true);
    const ok = solveColoring(doc, { catalog: catalog3, maxColors: 3, objective: 'economy', locks: {} });
    expect(ok.status).toBe('optimal');
    expect(ok.best!.usedColorCount).toBe(3);
  });

  it('重复 RGB 折叠为同一色位，且不能用不同身份规避邻接', () => {
    const doc = buildThreeStripePath();
    const dup = duplicateRgbCatalog();
    const r = solveColoring(doc, { catalog: dup, maxColors: 2, objective: 'economy', locks: {} }, pathCurrentColors(doc));
    expect(r.duplicateRgb[0].entryIds).toEqual(['C-RED', 'C-RED-DUP']);
    expect(r.best!.usedColorCount).toBe(2);
    const evasion = reverifyColoring(
      doc,
      { catalog: dup, maxColors: 3, objective: 'economy', locks: {} },
      { 'R-S1': 'C-RED', 'R-S2': 'C-RED-DUP', 'R-S3': 'C-BLUE' },
      pathCurrentColors(doc),
    );
    expect(evasion.ok).toBe(false);
    expect(evasion.conflictEdges[0].edgeKeys.length).toBeGreaterThan(0);
  });

  it('预算停不宣称最优，放宽后完整穷尽', () => {
    const doc = buildSixStripePath();
    const spec: ColoringSpec = { catalog: catalog3, maxColors: 3, objective: 'economy', locks: {}, nodeBudget: 4 };
    const stopped = solveColoring(doc, spec);
    expect(stopped.status).toBe('budget-exhausted');
    expect(stopped.exhaustive).toBe(false);
    expect(stopped.unfinished.length).toBeGreaterThan(0);
    const full = solveColoring(doc, { ...spec, nodeBudget: undefined });
    expect(full.status).toBe('optimal');
    expect(full.exhaustive).toBe(true);
    expect(full.best!.usedColorCount).toBe(2);
  });

  it('预算停返回的完整可行候选可安全原子确认（不宣称最优但重验通过）', () => {
    const doc = buildSixStripePath();
    const spec: ColoringSpec = { catalog: catalog3, maxColors: 3, objective: 'economy', locks: {}, nodeBudget: 30 };
    const stopped = solveColoring(doc, spec);
    // 该预算下若恰好已完整穷尽则跳过本断言分支；预算停时必须能确认且重验通过
    if (stopped.status === 'budget-exhausted' && stopped.best) {
      const current: Record<string, string | null> = {};
      for (const r of doc.regions) current[r.id] = r.color;
      const committed = commitColoring(doc, stopped.best.assignment, spec, current);
      expect(committed.ok).toBe(true);
      if (committed.ok) expect(committed.result.report.ok).toBe(true);
    } else {
      expect(stopped.status).toBe('optimal');
    }
  });

  it('未着色区首次赋色不计改色；留白方案重验失败', () => {
    const doc = buildThreeStripePath();
    const r = solveColoring(
      doc,
      { catalog: catalog3, maxColors: 2, objective: 'preserve', locks: {} },
      { 'R-S1': RGB_BLUE, 'R-S2': null, 'R-S3': null },
    );
    expect(r.best!.changeCount).toBe(0);
    const blank = { ...r.best!.assignment };
    delete blank['R-S2'];
    const rv = reverifyColoring(doc, { catalog: catalog3, maxColors: 2, objective: 'preserve', locks: {} }, blank);
    expect(rv.ok).toBe(false);
    expect(rv.uncolored).toContain('R-S2');
  });
});

describe('原子确认与独立重验', () => {
  it('commitColoring 成功时一次性替换全区颜色并可撤销回退，失败保原色', () => {
    const doc = buildThreeStripePath();
    const cur = pathCurrentColors(doc);
    const spec: ColoringSpec = { catalog: defaultCatalog().slice(0, 3), maxColors: 3, objective: 'economy', locks: {} };
    const r = solveColoring(doc, spec, cur);
    const before = doc.regions.map((x) => `${x.id}:${x.color}`).join('|');
    const committed = commitColoring(doc, r.best!.assignment, spec, cur);
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.result.applied).toHaveLength(1);
    expect(committed.result.report.ok).toBe(true);
    // 原稿未被修改
    expect(doc.regions.map((x) => `${x.id}:${x.color}`).join('|')).toBe(before);

    // 构造违规 assignment（相邻同色）必须被拒绝且原稿不变
    const bad = { 'R-S1': 'C-RED', 'R-S2': 'C-RED', 'R-S3': 'C-BLUE' };
    const rejected = commitColoring(committed.result.doc, bad, spec, cur);
    expect(rejected.ok).toBe(false);
    const kept = committed.result.doc.regions.map((x) => `${x.id}:${x.color}`).join('|');
    expect(kept).not.toContain('R-S2:#e03131');
  });

  it('候选区域与当前地图对不上时拒绝回填（旧候选不得回填新图）', () => {
    const doc = buildThreeStripePath();
    const cur = pathCurrentColors(doc);
    const spec: ColoringSpec = { catalog: defaultCatalog().slice(0, 3), maxColors: 3, objective: 'economy', locks: {} };
    const r = solveColoring(doc, spec, cur);
    const cut = splitRegionByPolyline(doc, {
      opId: 'NEW-CUT', regionId: 'R-S1',
      points: [pt(R(1, 2), R(0)), pt(R(1, 2), R(1))],
    });
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    const stale = commitColoring(cut.doc, r.best!.assignment, spec, cur);
    expect(stale.ok).toBe(false);
    expect(mapFingerprint(cut.doc)).not.toBe(mapFingerprint(doc));
  });
});

describe('导出 SVG 与色映射 JSON', () => {
  it('导出包含独立重验结论、邻接证据与改动明细；SVG 为 standalone 且含区域多边形', () => {
    const doc = buildThreeStripePath();
    const cur = pathCurrentColors(doc);
    const spec: ColoringSpec = { catalog: defaultCatalog().slice(0, 3), maxColors: 3, objective: 'economy', locks: {} };
    const r = solveColoring(doc, spec, cur);
    const bundle = exportColoring(doc, spec, r.best!.assignment, cur, '2026-12-04T00:00:00.000Z');
    expect(bundle.report.ok).toBe(true);
    expect(bundle.mapping.kind).toBe('rational-subdivision-color-mapping');
    expect(bundle.mapping.regions).toHaveLength(3);
    expect(bundle.mapping.adjacency).toHaveLength(2);
    expect(bundle.mapping.changeCount).toBe(1);
    expect(bundle.mapping.reverify.ok).toBe(true);
    expect(bundle.svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(bundle.svg).toContain('<polygon');
    const parsed = JSON.parse(bundle.mappingJson);
    expect(parsed.mapFingerprint).toBe(mapFingerprint(doc));
  });

  it('违规方案 SVG 标注红色警示且报告 ok=false', () => {
    const doc = buildThreeStripePath();
    const spec: ColoringSpec = { catalog: duplicateRgbCatalog(), maxColors: 3, objective: 'economy', locks: {} };
    const bad = { 'R-S1': 'C-RED', 'R-S2': 'C-RED-DUP', 'R-S3': 'C-BLUE' };
    const bundle = exportColoring(doc, spec, bad, pathCurrentColors(doc));
    expect(bundle.report.ok).toBe(false);
    expect(bundle.svg).toContain('独立重验未通过');
    expect(buildColoringSvg(doc, bundle.mapping.regions.reduce<Record<string, string>>((a, x) => { a[x.regionId] = x.rgb; return a; }, {}), bundle.report)).toContain('#dc2626');
  });
});

describe('指纹与实时违规边', () => {
  it('目录改 RGB 不改身份 -> 目录指纹变化并重新检出重复色；地图指纹随邻接变化', () => {
    const cat = defaultCatalog();
    const fp1 = catalogFingerprint(cat);
    const tweaked = cat.map((e) => (e.id === 'C-GREEN' ? { ...e, rgb: RGB_BLUE } : e));
    expect(catalogFingerprint(tweaked)).not.toBe(fp1);
    const doc = buildThreeStripePath();
    const cut = splitRegionByPolyline(doc, {
      opId: 'FP-CUT', regionId: 'R-S1',
      points: [pt(R(1, 2), R(0)), pt(R(1, 2), R(1))],
    });
    expect(cut.ok).toBe(true);
    if (cut.ok) expect(mapFingerprint(cut.doc)).not.toBe(mapFingerprint(doc));
  });

  it('findConflicts 直接按真实共边返回相邻同色边', () => {
    const doc = buildThreeStripePath();
    // 路径 S1-S2-S3，红/红/蓝：仅 S1-S2 一条同色冲突边
    const conflicts = findConflicts(doc, { 'R-S1': RGB_RED, 'R-S2': RGB_RED, 'R-S3': RGB_BLUE });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].a).toBe('R-S1');
    expect(conflicts[0].b).toBe('R-S2');
    expect(conflicts[0].rgb).toBe(RGB_RED);
    expect(conflicts[0].edgeKeys.length).toBeGreaterThan(0);
  });
});

function RGB_GREEN_HEX(): string {
  return '#2f9e44';
}
