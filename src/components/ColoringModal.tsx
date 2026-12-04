/**
 * 自动着色工作台弹窗：
 *  - 有序不透明 RGB 目录编辑（身份区分、重复 RGB 提示、顺序即裁决优先级）；
 *  - K、锁色、主准则、节点预算；应用默认已选定主准则，用户无需先决策算法；
 *  - 完整穷尽搜索结果：实际色数、变色区与原因、可行候选数、裁决向量、预算停/无解；
 *  - 点区域查看邻接证据（真实正长度共享边）、仅共点说明、锁色、手动临时预览与违规边；
 *  - 候选临时预览不写工程；确认走原子替换；导出 SVG 色稿 + 色映射 JSON（独立重验）。
 */
import { useMemo, useState } from 'react';
import { workbench, useWorkbench } from '../store/workbench';
import {
  buildAdjacency,
  normalizeOpaqueRgb,
  type ColoringObjective,
  type ColorCatalogEntry,
} from '../core/coloring';
import {
  buildThreeStripePath,
  buildFourRegionPinwheel,
  buildTriangleRegions,
  defaultCatalog,
} from '../core/color-scenario';
import type { ProjectDoc } from '../core/model';

function download(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function safeFileName(s: string): string {
  return s.replace(/[^\w一-龥-]+/g, '_').slice(0, 40) || 'coloring';
}

export function ColoringModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 关闭时完全不挂载内层（不订阅 store），避免后台异步保存引发无谓重渲染
  if (!open) return null;
  return <ColoringModalInner onClose={onClose} />;
}

function ColoringModalInner({ onClose }: { onClose: () => void }) {
  const state = useWorkbench();
  const session = state.coloring;
  const doc = state.doc;
  const [evidenceRegion, setEvidenceRegion] = useState<string | null>(null);
  const [budgetText, setBudgetText] = useState<string>('');

  const adjacency = useMemo(() => buildAdjacency(doc), [doc]);
  const spec = session.spec;
  const result = session.result;
  const stale = workbench.isColoringStale();

  const distinctRgbs = useMemo(() => {
    const seen: string[] = [];
    for (const e of spec.catalog) if (!seen.includes(e.rgb)) seen.push(e.rgb);
    return seen;
  }, [spec.catalog]);

  const catalogActions = {
    setRgb: (id: string, raw: string) => {
      let rgb: string;
      try {
        rgb = normalizeOpaqueRgb(raw);
      } catch {
        return;
      }
      workbench.updateColoringSpec({ catalog: spec.catalog.map((e) => (e.id === id ? { ...e, rgb } : e)) });
    },
    setLabel: (id: string, label: string) => {
      workbench.updateColoringSpec({ catalog: spec.catalog.map((e) => (e.id === id ? { ...e, label } : e)) });
    },
    move: (index: number, dir: -1 | 1) => {
      const j = index + dir;
      if (j < 0 || j >= spec.catalog.length) return;
      const next = [...spec.catalog];
      [next[index], next[j]] = [next[j], next[index]];
      workbench.updateColoringSpec({ catalog: next });
    },
    remove: (id: string) => {
      if (spec.catalog.length <= 1) return;
      const locks = Object.fromEntries(Object.entries(spec.locks).filter(([, e]) => e !== id));
      workbench.updateColoringSpec({
        catalog: spec.catalog.filter((e) => e.id !== id),
        maxColors: Math.min(spec.maxColors, spec.catalog.length - 1),
        locks,
      });
    },
    add: () => {
      const n = spec.catalog.length + 1;
      const id = `C-NEW-${Date.now().toString(36)}`;
      const palette = ['#e03131', '#1c7ed6', '#2f9e44', '#f08c00', '#7048e8', '#0ca678', '#e8590c', '#9c36b5'];
      const rgb = palette[(n - 1) % palette.length];
      workbench.updateColoringSpec({ catalog: [...spec.catalog, { id, rgb, label: `色${n}` }] });
    },
  };

  if (!open) return null;

  const setObjective = (objective: ColoringObjective) => workbench.updateColoringSpec({ objective });
  const setK = (k: number) =>
    workbench.updateColoringSpec({ maxColors: Math.max(1, Math.min(distinctRgbs.length || 1, Math.floor(k) || 1)) });

  /** 载入题目演示样例图（均由基础分割/模型不变量生成，邻接由共边表导出，非预置）。 */
  const loadDemo = (kind: 'path' | 'pinwheel' | 'triangle') => {
    if (kind === 'path') {
      workbench.loadDoc(buildThreeStripePath(), '着色演示：三竖条路径（当前红蓝绿）');
      workbench.openColoring();
      workbench.updateColoringSpec({ catalog: defaultCatalog().slice(0, 3), maxColors: 3, objective: 'preserve', locks: {} });
    } else if (kind === 'pinwheel') {
      workbench.loadDoc(buildFourRegionPinwheel(), '着色演示：中心四区只共点');
      workbench.openColoring();
      workbench.updateColoringSpec({ catalog: defaultCatalog().slice(0, 2), maxColors: 2, objective: 'economy', locks: {} });
    } else {
      workbench.loadDoc(buildTriangleRegions(), '着色演示：三邻接环 K=2 确无解');
      workbench.openColoring();
      workbench.updateColoringSpec({ catalog: defaultCatalog().slice(0, 3), maxColors: 2, objective: 'economy', locks: {} });
    }
    setEvidenceRegion(null);
    setBudgetText('');
  };

  const runSearch = () => {
    const budget = budgetText.trim() === '' ? undefined : Math.max(1, Math.floor(Number(budgetText)));
    // updateColoringSpec 同步改写 store 状态，紧接的搜索即可读到新预算
    workbench.updateColoringSpec({ nodeBudget: budget });
    workbench.runColoringSearch();
  };

  const evidenceNbIds = evidenceRegion ? [...(adjacency.neighbors[evidenceRegion] ?? [])].sort() : [];
  const pointOnlyOf = (rid: string) => adjacency.pointOnlyPairs.filter((p) => p.a === rid || p.b === rid);

  const exportBundle = () => {
    const bundle = workbench.buildColoringExport();
    if (!bundle) {
      window.alert('当前没有未失效的完整候选，无法导出；请重新搜索并确认地图未变化。');
      return;
    }
    if (!bundle.report.ok) {
      window.alert(`独立重验未通过，拒绝导出：${bundle.report.violations.map((v) => v.message).join('；')}`);
      return;
    }
    const base = safeFileName(doc.name);
    download(`${base}.coloring.svg`, bundle.svg, 'image/svg+xml;charset=utf-8');
    download(`${base}.color-mapping.json`, bundle.mappingJson, 'application/json;charset=utf-8');
  };

  const best = result?.best ?? null;
  const entryRgb = new Map(spec.catalog.map((e) => [e.id, e.rgb]));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide coloring-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="分区自动着色工作台">
        <div className="modal-head">
          <h3>分区自动着色（真实共边邻接 · 完整穷尽回溯）</h3>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="modal-body coloring-body">
          <div className="coloring-demos">
            <span className="muted small">演示样例（基础分割生成，非预置邻接）：</span>
            <button type="button" className="btn btn-sm" onClick={() => loadDemo('path')}>三竖条路径·红蓝绿</button>
            <button type="button" className="btn btn-sm" onClick={() => loadDemo('pinwheel')}>中心四区只共点</button>
            <button type="button" className="btn btn-sm" onClick={() => loadDemo('triangle')}>三邻接环·K2 无解</button>
          </div>
          {stale && (
            <div className="coloring-banner stale">
              地图或配色规格已变化：旧邻接与候选资格失效，旧候选不会回填新图。请重新搜索。
            </div>
          )}

          <div className="coloring-grid">
            {/* 左：规格 */}
            <section className="coloring-col">
              <h4>① 配色规格</h4>
              <div className="coloring-objective" role="group" aria-label="主准则">
                <label className={spec.objective === 'economy' ? 'active' : ''}>
                  <input type="radio" name="color-objective" checked={spec.objective === 'economy'} onChange={() => setObjective('economy')} />
                  省色优先（先最少用色，再少改区）
                </label>
                <label className={spec.objective === 'preserve' ? 'active' : ''}>
                  <input type="radio" name="color-objective" checked={spec.objective === 'preserve'} onChange={() => setObjective('preserve')} />
                  保旧优先（先少改已着色区，再少用色）
                </label>
              </div>
              <p className="muted small">应用默认选定单一主准则，同级一律按稳定区号色索引向量裁决，无需先选算法。</p>

              <div className="coloring-k-row">
                <label>
                  最大可用色数 K
                  <input
                    type="number" min={1} max={Math.max(1, distinctRgbs.length)} value={spec.maxColors}
                    onChange={(e) => setK(Number(e.target.value))}
                  />
                </label>
                <label>
                  节点预算（空=不限）
                  <input type="number" min={1} placeholder="不限" value={budgetText} onChange={(e) => setBudgetText(e.target.value)} />
                </label>
                <span className="muted small">目录去重色位 {distinctRgbs.length} 个</span>
              </div>

              <h5>有序不透明 RGB 目录（顺序即裁决优先级）</h5>
              <ul className="catalog-list">
                {spec.catalog.map((e, i) => {
                  const dup = distinctRgbs.indexOf(e.rgb) !== spec.catalog.findIndex((x) => x.rgb === e.rgb);
                  return (
                    <li key={e.id} className="catalog-row">
                      <span className="catalog-index">{i}</span>
                      <input type="color" value={e.rgb} onChange={(ev) => catalogActions.setRgb(e.id, ev.target.value)} aria-label={`${e.id} RGB`} />
                      <code className="mono small">{e.rgb}</code>
                      <input
                        className="catalog-label" value={e.label ?? ''} placeholder="备注"
                        onChange={(ev) => catalogActions.setLabel(e.id, ev.target.value)}
                      />
                      {dup && <span className="badge badge-amber" title="身份不同但 RGB 相同：搜索时折叠为同一色位，不能规避邻接">重复 RGB</span>}
                      <span className="catalog-row-btns">
                        <button type="button" className="icon-btn" disabled={i === 0} onClick={() => catalogActions.move(i, -1)} title="上移">↑</button>
                        <button type="button" className="icon-btn" disabled={i === spec.catalog.length - 1} onClick={() => catalogActions.move(i, 1)} title="下移">↓</button>
                        <button type="button" className="icon-btn" disabled={spec.catalog.length <= 1} onClick={() => catalogActions.remove(e.id)} title="删除">✕</button>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <button type="button" className="btn btn-sm" onClick={catalogActions.add}>＋ 新增目录色</button>

              <h5>锁色（必须保留）</h5>
              <ul className="lock-list">
                {doc.regions.map((r) => (
                  <li key={r.id}>
                    <span className="swatch" style={{ background: r.color }} />
                    <span className="lock-region-name">{r.name}</span>
                    <select
                      value={spec.locks[r.id] ?? ''}
                      onChange={(e) => workbench.toggleColorLock(r.id, e.target.value === '' ? null : e.target.value)}
                    >
                      <option value="">无锁</option>
                      {spec.catalog.map((c) => (
                        <option key={c.id} value={c.id}>{c.label ?? c.id}（{c.rgb}）</option>
                      ))}
                    </select>
                  </li>
                ))}
              </ul>

              <div className="coloring-actions">
                <button type="button" className="btn btn-primary" onClick={runSearch}>🔍 完整穷尽搜索</button>
                <button type="button" className="btn" onClick={() => workbench.previewColoringCandidate()} disabled={!best || stale}>预览候选</button>
                <button type="button" className="btn" onClick={() => workbench.clearColoringPreview()} disabled={workbench.effectivePreviewRgb() === null}>清除预览</button>
              </div>
            </section>

            {/* 右：结果与候选 */}
            <section className="coloring-col">
              <h4>② 搜索结果与候选</h4>
              {!result && <p className="muted small">设置规格后点击「完整穷尽搜索」。邻接仅由当前地图的正长度共享边实时重建，不读标签、不做几何简化。</p>}
              {result?.status === 'invalid-spec' && (
                <div className="coloring-banner bad">
                  <strong>规格无效，未开始搜索：</strong>
                  <ul>{result.specErrors.map((m, i) => <li key={i}>{m}</li>)}</ul>
                </div>
              )}
              {result?.status === 'unsat' && (
                <div className="coloring-banner bad">
                  <strong>确无可着色方案</strong>
                  <p className="small">已完整穷尽 {result.nodesVisited} 个回溯节点、0 个可行候选（exhaustive=true）。请增大 K、调整锁或目录。</p>
                </div>
              )}
              {result?.status === 'budget-exhausted' && (
                <div className="coloring-banner warn">
                  <strong>预算停（未宣称最优/无解）</strong>
                  <ul className="small">{result.unfinished.map((u, i) => <li key={i}>{u}</li>)}</ul>
                  {best && <p className="small">下列为预算内找到的最佳<strong>完整可行</strong>候选，可预览/确认，但不是最优性结论。</p>}
                </div>
              )}
              {result?.status === 'optimal' && (
                <div className="coloring-banner ok">
                  <strong>完整穷尽得最优候选</strong>
                  <p className="small">
                    实际色数 <strong>{best!.usedColorCount}</strong>（K={spec.maxColors}）·
                    变色区 <strong>{best!.changeCount}</strong> ·
                    完整可行候选 {result.feasibleCount} 个 · 回溯节点 {result.nodesVisited} · exhaustive=true
                  </p>
                  <p className="mono small">裁决向量（稳定区号色索引）=[{best!.decisionVector.join(',')}]</p>
                </div>
              )}

              {best && (
                <>
                  <h5>逐区候选（实际色数 {best.usedColorCount}，变色 {best.changeCount} 区）</h5>
                  <table className="candidate-table">
                    <thead>
                      <tr><th>区域（稳定 id）</th><th>当前</th><th>候选</th><th>状态/原因</th><th>邻接证据</th><th>手动预览</th></tr>
                    </thead>
                    <tbody>
                      {adjacency.regionIds.map((rid) => {
                        const r = doc.regions.find((x) => x.id === rid)!;
                        const entryId = best.assignment[rid];
                        const rgb = entryRgb.get(entryId) ?? '';
                        const changed = best.changedRegions.some((c) => c.regionId === rid);
                        const locked = spec.locks[rid] !== undefined;
                        const cur = workbench.currentColors()[rid];
                        return (
                          <tr key={rid} className={evidenceRegion === rid ? 'evidence-on' : ''}>
                            <td>
                              <button type="button" className="link-btn" onClick={() => setEvidenceRegion(evidenceRegion === rid ? null : rid)}>
                                {r.name} <span className="mono muted">{rid}</span>
                              </button>
                            </td>
                            <td><span className="swatch" style={{ background: cur ?? '#fff' }} /><code className="mono small">{cur}</code></td>
                            <td><span className="swatch" style={{ background: rgb }} /><code className="mono small">{rgb}</code></td>
                            <td>
                              {locked && <span className="badge badge-blue">锁色保留</span>}
                              {changed ? (
                                <span className="badge badge-amber">改色：{cur} → {rgb}</span>
                              ) : (
                                <span className="badge badge-green">{cur === null ? '未着色→首次赋色（不计改色）' : '维持原色'}</span>
                              )}
                            </td>
                            <td><span className="muted small">{(adjacency.neighbors[rid]?.size ?? 0)} 邻区 · {pointOnlyOf(rid).length} 仅共点</span></td>
                            <td>
                              <span className="manual-preview">
                                {spec.catalog.map((c) => (
                                  <button
                                    key={c.id} type="button" title={`临时预览 ${c.label ?? c.id}`}
                                    className="mini-swatch" style={{ background: c.rgb }}
                                    onClick={() => workbench.previewRegionColor(rid, c.id)}
                                  />
                                ))}
                                <button type="button" className="icon-btn btn-sm" onClick={() => workbench.previewRegionColor(rid, null)}>清</button>
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>

                  {evidenceRegion && (
                    <div className="evidence-box">
                      <h5>「{doc.regions.find((x) => x.id === evidenceRegion)?.name}」邻接证据</h5>
                      {evidenceNbIds.length === 0 ? (
                        <p className="muted small">无邻区（没有任何正长度共享边）。</p>
                      ) : (
                        <ul className="evidence-list">
                          {evidenceNbIds.map((nb) => {
                            const ev = adjacency.evidence[evidenceRegion][nb];
                            const nbRegion = doc.regions.find((x) => x.id === nb);
                            return (
                              <li key={nb}>
                                <span className="swatch" style={{ background: nbRegion?.color }} />
                                <strong>{nbRegion?.name ?? nb}</strong> <span className="mono muted small">{nb}</span>
                                <span className="muted small">共享正长度边 {ev.edgeKeys.length} 条：</span>
                                <code className="mono small">{ev.edgeKeys.join('、')}</code>
                                {ev.edgeIds.length > 0 && <span className="muted small">（edgeId {ev.edgeIds.join('、')}）</span>}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {pointOnlyOf(evidenceRegion).length > 0 && (
                        <div className="pointonly-note">
                          <strong>仅共顶点（不要求异色）：</strong>
                          {pointOnlyOf(evidenceRegion).map((p) => {
                            const other = p.a === evidenceRegion ? p.b : p.a;
                            return <span key={`${p.a}|${p.b}`} className="badge badge-slate">{doc.regions.find((x) => x.id === other)?.name ?? other} @ {p.vertexIds.join('、')}</span>;
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="coloring-summary">
                    <h5>变色区与原因</h5>
                    {best.changedRegions.length === 0 ? (
                      <p className="muted small">无变色区：所有已着色区维持原色（未着色区首次赋色不计改色基准）。</p>
                    ) : (
                      <ul className="change-list">
                        {best.changedRegions.map((c) => (
                          <li key={c.regionId}>
                            <strong>{doc.regions.find((x) => x.id === c.regionId)?.name ?? c.regionId}</strong>
                            <span className="swatch" style={{ background: c.fromRgb }} />→<span className="swatch" style={{ background: c.toRgb }} />
                            <code className="mono small">{c.fromRgb} → {c.toRgb}</code>
                            <span className="muted small">原因：满足相邻异色约束下的{spec.objective === 'economy' ? '最少用色' : '最少改动'}最优</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {session.previewConflicts.length > 0 && (
                    <div className="coloring-banner bad">
                      <strong>当前临时预览存在 {session.previewConflicts.length} 条违规共边（画布红色虚线）：</strong>
                      <ul className="small">
                        {session.previewConflicts.map((c) => (
                          <li key={`${c.a}|${c.b}`}>{c.a} 与 {c.b} 同色 {c.rgb}，共边 {c.edgeKeys.join('、')}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="coloring-actions">
                    <button
                      type="button" className="btn btn-primary" disabled={stale || !best}
                      title={result?.status === 'budget-exhausted' ? '该候选完整验证可行但未证明最优（预算停），确认仍安全' : undefined}
                      onClick={() => {
                        const r = workbench.confirmColoring();
                        if (!r.ok) window.alert(r.message);
                        else onClose();
                      }}
                    >
                      ✓ 原子确认（一次性替换全区颜色）
                    </button>
                    <button type="button" className="btn" onClick={() => { workbench.clearColoringPreview(); onClose(); }}>取消（保原色）</button>
                    <button type="button" className="btn" onClick={exportBundle} disabled={stale}>⬇ 导出 SVG + 色映射 JSON</button>
                  </div>
                  <p className="muted small">确认经独立重验（真实共边异色、锁、色数、改动、无留白）通过才提交单条历史；取消或失败保留原色。临时预览不会自动保存，刷新也不会被当作已采用。</p>
                </>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

export function coloringPreviewOf(doc: ProjectDoc): { rgb: Record<string, string>; conflictKeys: Set<string> } | null {
  const rgb = workbench.effectivePreviewRgb();
  if (!rgb) return null;
  const conflictKeys = new Set<string>();
  for (const c of workbench.state.coloring.previewConflicts) for (const k of c.edgeKeys) conflictKeys.add(k);
  void doc;
  return { rgb, conflictKeys };
}

export type { ColorCatalogEntry };
