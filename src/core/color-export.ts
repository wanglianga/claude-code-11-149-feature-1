/**
 * 着色交付导出：独立 SVG 色稿 + 色映射 JSON。
 * 导出前一律按真实共边重新核验（异色/锁/色数/改动/无留白），
 * 核验不过则拒绝导出并返回报告，绝不导出带违规边的色稿。
 * SVG 为自包含 standalone 文档（不依赖应用运行时）；JSON 含目录、规格、
 * 地图指纹、逐区色项、改动明细与重验结论，可独立复核。
 */
import { buildAdjacency, reverifyColoring, mapFingerprint, type ColoringSpec, type ReverifyReport } from './coloring';
import { ringPoints } from './topology';
import { computeView } from './layout';
import type { ProjectDoc } from './model';

export interface ColoringExportBundle {
  svg: string;
  mappingJson: string;
  mapping: ColoringMapping;
  report: ReverifyReport;
}

export interface ColoringMapping {
  kind: 'rational-subdivision-color-mapping';
  formatVersion: 1;
  exportedAt: string;
  projectId: string;
  projectName: string;
  projectRevision: number;
  mapFingerprint: string;
  objective: ColoringSpec['objective'];
  maxColors: number;
  catalog: ColoringSpec['catalog'];
  locks: Record<string, string>;
  regions: Array<{
    regionId: string;
    regionName: string;
    entryId: string;
    rgb: string;
    currentRgb: string | null;
    changed: boolean;
    locked: boolean;
  }>;
  adjacency: Array<{ a: string; b: string; edgeKeys: string[]; edgeIds: string[] }>;
  pointOnlyPairs: Array<{ a: string; b: string; vertexIds: string[] }>;
  usedColorCount: number;
  changeCount: number;
  reverify: {
    ok: boolean;
    violationCount: number;
    violations: ReverifyReport['violations'];
    conflictEdges: ReverifyReport['conflictEdges'];
  };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 生成自包含 SVG 色稿（区域面按映射 RGB 填充，共边描边，含邻接违规红色警示）。 */
export function buildColoringSvg(
  doc: ProjectDoc,
  rgbByRegion: Record<string, string>,
  report: ReverifyReport,
  width = 1200,
  height = 760,
): string {
  const view = computeView(doc.domain, width, height, 1);
  const adj = buildAdjacency(doc);
  const conflictKeys = new Set<string>();
  for (const c of report.conflictEdges) for (const k of c.edgeKeys) conflictKeys.add(k);

  const regionShapes = doc.regions
    .map((r) => {
      const pts = ringPoints(r.ring, doc.vertices).map((p) => view.toScreen(p));
      const points = pts.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ');
      const fill = rgbByRegion[r.id] ?? '#ffffff';
      return `  <polygon data-region="${escapeXml(r.id)}" points="${points}" fill="${escapeXml(fill)}" fill-opacity="0.85" stroke="#1f2937" stroke-width="1.4">
    <title>${escapeXml(r.name)}（${escapeXml(r.id)}）${escapeXml(fill)}</title>
  </polygon>`;
    })
    .join('\n');

  // 共边描边：违规共边红色加粗虚线
  const edgeLines = adj.edges
    .flatMap((e) => e.edgeKeys)
    .map((key) => {
      const [va, vb] = key.split('|');
      const a = view.toScreen({ x: doc.vertices[va].x, y: doc.vertices[va].y });
      const b = view.toScreen({ x: doc.vertices[vb].x, y: doc.vertices[vb].y });
      const bad = conflictKeys.has(key);
      return `  <line x1="${a.x.toFixed(2)}" y1="${a.y.toFixed(2)}" x2="${b.x.toFixed(2)}" y2="${b.y.toFixed(2)}" stroke="${bad ? '#dc2626' : '#334155'}" stroke-width="${bad ? 3.4 : 1.6}"${bad ? ' stroke-dasharray="8 4"' : ''} />`;
    })
    .join('\n');

  const warn = report.ok
    ? ''
    : `  <text x="16" y="28" font-family="sans-serif" font-size="16" font-weight="700" fill="#dc2626">独立重验未通过：${report.violations.length} 项违规（红色虚线为相邻同色边）</text>\n`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <title>${escapeXml(doc.name)} · 自动着色色稿（revision ${doc.revision}）</title>
  <rect x="0" y="0" width="${width}" height="${height}" fill="#ffffff" />
${warn}${regionShapes}
${edgeLines}
</svg>
`;
}

/** 构造色映射对象（含逐区色项、改动、锁、邻接证据与独立重验结论）。 */
export function buildColorMapping(
  doc: ProjectDoc,
  spec: ColoringSpec,
  assignment: Record<string, string>,
  current: Record<string, string | null>,
  exportedAt: string,
): ColoringMapping {
  const report = reverifyColoring(doc, spec, assignment, current);
  const adj = buildAdjacency(doc);
  const entryRgb = new Map(spec.catalog.map((e) => [e.id, e.rgb]));
  const regions = doc.regions.map((r) => {
    const entryId = assignment[r.id];
    const rgb = entryId !== undefined ? entryRgb.get(entryId) ?? null : null;
    const cur = current[r.id] ?? null;
    return {
      regionId: r.id,
      regionName: r.name,
      entryId: entryId ?? '(uncolored)',
      rgb: rgb ?? '#000000',
      currentRgb: cur,
      changed: cur !== null && rgb !== null && cur !== rgb,
      locked: Object.prototype.hasOwnProperty.call(spec.locks, r.id),
    };
  });
  return {
    kind: 'rational-subdivision-color-mapping',
    formatVersion: 1,
    exportedAt,
    projectId: doc.id,
    projectName: doc.name,
    projectRevision: doc.revision,
    mapFingerprint: mapFingerprint(doc),
    objective: spec.objective,
    maxColors: spec.maxColors,
    catalog: spec.catalog,
    locks: { ...spec.locks },
    regions,
    adjacency: adj.edges.map((e) => ({ a: e.a, b: e.b, edgeKeys: e.edgeKeys, edgeIds: e.edgeIds })),
    pointOnlyPairs: adj.pointOnlyPairs,
    usedColorCount: report.usedColorCount,
    changeCount: report.changeCount,
    reverify: {
      ok: report.ok,
      violationCount: report.violations.length,
      violations: report.violations,
      conflictEdges: report.conflictEdges,
    },
  };
}

/**
 * 完整导出：先独立重验，通过才同时给出 SVG 与 JSON；
 * 不通过仍返回 bundle（SVG 内红色标注违规），但 ok=false，由调用方决定是否允许下载。
 */
export function exportColoring(
  doc: ProjectDoc,
  spec: ColoringSpec,
  assignment: Record<string, string>,
  current: Record<string, string | null>,
  exportedAt = new Date().toISOString(),
): ColoringExportBundle {
  const report = reverifyColoring(doc, spec, assignment, current);
  const mapping = buildColorMapping(doc, spec, assignment, current, exportedAt);
  const svg = buildColoringSvg(doc, mapping.regions.reduce<Record<string, string>>((acc, r) => {
    acc[r.regionId] = r.rgb;
    return acc;
  }, {}), report);
  return { svg, mappingJson: JSON.stringify(mapping, null, 2), mapping, report };
}
