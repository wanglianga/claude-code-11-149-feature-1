/**
 * 工作台状态：当前工程文档 + 撤销/重做快照栈 + 审计日志 + IndexedDB 自动保存。
 * 框架无关的可观察类，React 经 useSyncExternalStore 订阅。
 * 所有几何变更都走 core 的事务操作（整候选校验通过才进入 doc）。
 */
import { useSyncExternalStore } from 'react';
import type { ProjectDoc } from '../core/model';
import { createInitialProject } from '../core/project';
import { AuditLog, GeometryJobRunner } from '../core/audit';
import { cloneDoc } from '../core/serialize';
import {
  buildEdgeTable,
  neighborsOf,
  type EdgeTableEntry,
} from '../core/topology';
import {
  commitRegionMeta,
  commitVertexMove,
  mergeRegions,
  splitRegionByPolyline,
  commitColoring,
  type MergeRequest,
  type OpResult,
  type SplitRequest,
} from '../core/ops';
import {
  solveColoring,
  findConflicts,
  mapFingerprint,
  specFingerprint,
  buildAdjacency,
  type ColoringSearchResult,
  type ColoringSpec,
  type CurrentColorMap,
} from '../core/coloring';
import { exportColoring, type ColoringExportBundle } from '../core/color-export';
import {
  canonicalInitialDoc,
  stepDragMiddlePoint,
  stepMiddleHorizontal,
  stepMergeMiddle,
  stepVertical4,
  stepVertical8,
  canonicalNeighborQuery,
} from '../core/scenario';
import { runAllChecks, type CheckResult } from '../core/verification';
import {
  autosaveDoc,
  loadAutosave,
  saveProjectDoc,
  saveColoringState,
  loadColoringState,
  clearColoringState,
} from './idb';

export type SaveState = 'loading' | 'idle' | 'saving' | 'saved' | 'error';

export interface ColoringSession {
  open: boolean;
  spec: ColoringSpec;
  /** 搜索结果对应的地图指纹与规格指纹；任一变化则结果资格失效、不得回填新图 */
  mapFp: string | null;
  specFp: string | null;
  result: ColoringSearchResult | null;
  /** 整体候选临时预览（regionId -> RGB）；仅内存，不写 doc、不自动保存 */
  preview: Record<string, string> | null;
  /** 单区手动临时预览（regionId -> RGB，null 表示清除该区手动预览） */
  manual: Record<string, string>;
  /** 当前临时预览相对真实共边的违规边（每次预览变更实时重算） */
  previewConflicts: ReturnType<typeof findConflicts>;
  busy: boolean;
}

export interface WorkbenchState {
  doc: ProjectDoc;
  past: ProjectDoc[];
  future: ProjectDoc[];
  auditTick: number;
  saveState: SaveState;
  savedAt: string | null;
  error: string | null;
  busy: boolean;
  demoRunning: boolean;
  coloring: ColoringSession;
}

const HISTORY_LIMIT = 100;

/** 默认配色规格：应用直接选定主准则（省色优先），不要求使用者先决策算法。 */
function defaultColoringSpec(): ColoringSpec {
  return {
    catalog: [
      { id: 'C-RED', rgb: '#e03131', label: '红' },
      { id: 'C-BLUE', rgb: '#1c7ed6', label: '蓝' },
      { id: 'C-GREEN', rgb: '#2f9e44', label: '绿' },
      { id: 'C-AMBER', rgb: '#f08c00', label: '橙' },
      { id: 'C-PURPLE', rgb: '#7048e8', label: '紫' },
    ],
    maxColors: 4,
    objective: 'economy',
    locks: {},
  };
}

function closedSession(): ColoringSession {
  return {
    open: false,
    spec: defaultColoringSpec(),
    mapFp: null,
    specFp: null,
    result: null,
    preview: null,
    manual: {},
    previewConflicts: [],
    busy: false,
  };
}

class Workbench {
  state: WorkbenchState;
  readonly audit = new AuditLog();
  readonly jobRunner = new GeometryJobRunner();
  private listeners = new Set<() => void>();
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private initStarted = false;
  private initPromise: Promise<void> | null = null;

  constructor() {
    this.state = {
      doc: createInitialProject(),
      past: [],
      future: [],
      auditTick: 0,
      saveState: 'loading',
      savedAt: null,
      error: null,
      busy: false,
      demoRunning: false,
      coloring: closedSession(),
    };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): WorkbenchState => this.state;

  private patch(p: Partial<WorkbenchState>): void {
    this.state = { ...this.state, ...p };
    this.listeners.forEach((l) => l());
  }

  private bumpAudit(): void {
    this.patch({ auditTick: this.state.auditTick + 1 });
  }

  /** 启动时从 IndexedDB 恢复自动保存；无则使用初始 12×6 单区域工程。 */
  async init(): Promise<void> {
    if (this.initStarted) return;
    this.initStarted = true;
    this.initPromise = this.doInit();
    return this.initPromise;
  }

  /** 等待初始化（含配色状态恢复的全部 IndexedDB 往返）完成；未启动时立即 resolve。 */
  whenReady(): Promise<void> {
    return this.initPromise ?? Promise.resolve();
  }

  private async doInit(): Promise<void> {
    try {
      const auto = await loadAutosave();
      if (auto) {
        this.patch({ doc: auto, saveState: 'saved', savedAt: auto.updatedAt });
        this.audit.add('persist', `已从 IndexedDB 恢复上次工程（revision ${auto.revision}，${auto.regions.length} 个区域）`);
      } else {
        this.audit.add('info', '本地工作区就绪：初始为 12×6 有理闭矩形，仅一个区域');
        this.patch({ saveState: 'idle' });
      }
      // 无论是否有自动保存工程，都尝试恢复配色规格/结果（指纹失配时只保留规格、丢弃旧结果）
      await this.restoreColoringState();
    } catch (err) {
      this.audit.add('error', `IndexedDB 恢复失败，使用初始工程：${(err as Error).message}`);
      this.patch({ saveState: 'idle' });
    }
    this.bumpAudit();
  }

  clearError(): void {
    this.patch({ error: null });
  }

  /** 记录一条自定义审计（如导出文件），并刷新审计面板。 */
  logInfo(kind: 'persist' | 'info' | 'validate', message: string): void {
    this.audit.add(kind, message, { revision: this.state.doc.revision });
    this.bumpAudit();
  }

  private scheduleAutosave(): void {
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.patch({ saveState: 'saving' });
    this.autosaveTimer = setTimeout(() => {
      this.autosaveTimer = null;
      this.runAutosave();
    }, 500);
  }

  private autosaveChain: Promise<void> = Promise.resolve();

  private runAutosave(): void {
    const doc = this.state.doc;
    this.autosaveChain = this.autosaveChain
      .then(() => autosaveDoc(doc))
      .then(() => {
        if (this.state.doc === doc) this.patch({ saveState: 'saved', savedAt: new Date().toISOString() });
      })
      .catch((err) => this.patch({ saveState: 'error', error: `自动保存失败：${(err as Error).message}` }));
  }

  /** 立即取消待触发的防抖定时器并把当前文档写入 IndexedDB（页面卸载/测试排空用）。 */
  async flushAutosave(): Promise<void> {
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
      this.runAutosave();
    }
    await this.autosaveChain;
  }

  /** 把一个 core 操作结果提交进历史与审计。失败只记录，不改动 doc。 */
  private commitResult(res: OpResult, label: string): boolean {
    if (!res.ok) {
      this.patch({ error: res.error.message });
      this.audit.add('error', `${label}被拒绝：${res.error.message}`);
      this.bumpAudit();
      return false;
    }
    const { doc, events } = res;
    const past = [...this.state.past, this.state.doc].slice(-HISTORY_LIMIT);
    this.patch({ doc, past, future: [], error: null });
    this.audit.add('op', label, { revision: doc.revision });
    for (const ev of events) {
      this.audit.add(ev.kind === 'repair' ? 'repair' : 'info', ev.message, {
        edgeId: ev.edgeIds?.[0],
        regionIds: undefined,
        revision: doc.revision,
      });
    }
    this.invalidateColoringForMapChange('工程事务');
    this.bumpAudit();
    this.scheduleAutosave();
    return true;
  }

  split(req: SplitRequest): OpResult {
    const res = splitRegionByPolyline(this.state.doc, req);
    this.commitResult(res, `折线分区（目标 ${req.regionId}）`);
    return res;
  }

  merge(req: MergeRequest): OpResult {
    const res = mergeRegions(this.state.doc, req);
    this.commitResult(res, `合并区域 ${req.regionIds.join(' + ')}`);
    return res;
  }

  dragVertex(vertexId: string, pos: Parameters<typeof commitVertexMove>[2], opId?: string): OpResult {
    const res = commitVertexMove(this.state.doc, vertexId, pos, opId);
    this.commitResult(res, `拖动顶点 ${vertexId}`);
    return res;
  }

  renameRegion(regionId: string, name: string): void {
    const res = commitRegionMeta(this.state.doc, regionId, { name });
    this.commitResult(res, `重命名区域 ${regionId} → ${name}`);
  }

  setRegionColor(regionId: string, color: string): void {
    const res = commitRegionMeta(this.state.doc, regionId, { color });
    this.commitResult(res, `设置区域颜色 ${regionId} ${color}`);
    // 改色基准变化：着色会话里的旧结果/预览失效，避免按旧基准统计改动数
    const s = this.state.coloring;
    if (s.open && s.result) {
      this.patch({ coloring: { ...this.state.coloring, result: null, preview: null, manual: {}, previewConflicts: [] } });
      this.audit.add('info', '区域当前颜色已手动调整：着色改色基准变化，旧候选失效，请重新搜索', {
        revision: this.state.doc.revision,
      });
      this.bumpAudit();
    }
  }

  setProjectName(name: string): void {
    const doc = cloneDoc(this.state.doc);
    doc.name = name;
    doc.updatedAt = new Date().toISOString();
    doc.revision += 1;
    this.patch({ doc });
    this.audit.add('op', `工程重命名为「${name}」`, { revision: doc.revision });
    this.bumpAudit();
    this.scheduleAutosave();
  }

  undo(): void {
    const { past, future, doc } = this.state;
    if (past.length === 0) return;
    const prev = past[past.length - 1];
    this.patch({ doc: prev, past: past.slice(0, -1), future: [doc, ...future].slice(0, HISTORY_LIMIT), error: null });
    this.audit.add('op', `撤销（回到 revision ${prev.revision}）`, { revision: prev.revision });
    this.invalidateColoringForMapChange('撤销');
    this.bumpAudit();
    this.scheduleAutosave();
  }

  redo(): void {
    const { past, future, doc } = this.state;
    if (future.length === 0) return;
    const next = future[0];
    this.patch({ doc: next, past: [...past, doc].slice(-HISTORY_LIMIT), future: future.slice(1), error: null });
    this.audit.add('op', `重做（到 revision ${next.revision}）`, { revision: next.revision });
    this.invalidateColoringForMapChange('重做');
    this.bumpAudit();
    this.scheduleAutosave();
  }

  /** 整体载入一份文档（新建/导入/打开/演练重置）。 */
  loadDoc(doc: ProjectDoc, label: string, resetHistory = true): void {
    this.jobRunner.invalidate();
    this.patch({
      doc,
      past: resetHistory ? [] : this.state.past,
      future: [],
      error: null,
      coloring: closedSession(),
    });
    // 覆盖写空会话（同键），避免旧工程的搜索结果回填新图
    void this.persistColoringState();
    this.audit.add('op', label, { revision: doc.revision });
    this.bumpAudit();
    this.scheduleAutosave();
  }

  newProject(): void {
    this.loadDoc(createInitialProject({ now: new Date().toISOString() }), '新建空白 12×6 工程（初始单区域）');
  }

  async saveNamed(): Promise<{ ok: boolean; error?: string }> {
    try {
      await saveProjectDoc(this.state.doc);
      this.patch({ saveState: 'saved', savedAt: new Date().toISOString() });
      this.audit.add('persist', `工程「${this.state.doc.name}」已写入 IndexedDB（id=${this.state.doc.id}）`, {
        revision: this.state.doc.revision,
      });
      this.bumpAudit();
      return { ok: true };
    } catch (err) {
      const message = (err as Error).message;
      this.patch({ saveState: 'error', error: `保存到 IndexedDB 失败：${message}` });
      this.audit.add('error', `IndexedDB 保存失败：${message}`);
      this.bumpAudit();
      return { ok: false, error: message };
    }
  }

  /** 记录一次真实共边访问（画布点边）。 */
  recordEdgePick(entry: EdgeTableEntry): void {
    this.audit.recordEdgeAccess(entry, '画布点选边', this.state.doc.revision);
    this.bumpAudit();
  }

  /** 区域选择/邻区跳转时的邻接查询：逐条访问相关共边并累计计数。 */
  logNeighborQuery(regionId: string, source = '区域清单/检查器'): void {
    const nbs = neighborsOf(this.state.doc, regionId);
    this.audit.recordNeighborQuery(regionId, nbs, this.state.doc.revision);
    const table = buildEdgeTable(this.state.doc);
    for (const e of table) {
      if (e.uses.some((u) => u.regionId === regionId) && e.uses.length === 2) {
        this.audit.recordEdgeAccess(e, source, this.state.doc.revision);
      }
    }
    this.bumpAudit();
  }

  /**
   * 一键执行题目基准流程（每步独立提交，可逐步撤销）。
   * 返回最终文档与是否成功；UI 负责设置选择。
   */
  async runCanonicalDemo(onStep?: (label: string) => void): Promise<boolean> {
    if (this.state.demoRunning) return false;
    this.patch({ demoRunning: true, error: null });
    try {
      this.loadDoc(canonicalInitialDoc(), '基准演练：载入 12×6 初始域');
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const steps: Array<{ label: string; run: (d: ProjectDoc) => OpResult }> = [
        { label: '① x=4 竖切 → 西带/东余带', run: stepVertical4 },
        { label: '② x=8 竖切 → 三条竖带', run: stepVertical8 },
        { label: '③ 中带 y=3 横分（T 接共享顶点传播）', run: stepMiddleHorizontal },
        { label: '④ 拖动中部共享点 V-MW → (9/2, 5/2)', run: stepDragMiddlePoint },
      ];
      for (const s of steps) {
        onStep?.(s.label);
        const res = s.run(this.state.doc);
        if (!res.ok) {
          this.commitResult(res, `基准演练 ${s.label}`);
          return false;
        }
        this.commitResult(res, `基准演练：${s.label}`);
        await wait(260);
      }
      // ⑤ 查询所有邻区与中部点接边（真实访问留痕）
      const q = canonicalNeighborQuery(this.state.doc);
      for (const e of q.edgesAtMiddlePoint) {
        this.audit.recordEdgeAccess(e, '基准演练·中部共享点查询', this.state.doc.revision);
      }
      for (const [rid, nbs] of Object.entries(q.neighborsByRegion)) {
        this.audit.recordNeighborQuery(rid, nbs, this.state.doc.revision);
      }
      this.bumpAudit();
      onStep?.('⑤ 查询所有邻区（见审计面板）');
      await wait(260);
      // ⑥ 合并两中块
      onStep?.('⑥ 合并两个中块');
      const merge = stepMergeMiddle(this.state.doc);
      if (!merge.ok) {
        this.commitResult(merge, '基准演练 ⑥ 合并');
        return false;
      }
      this.commitResult(merge, '基准演练：⑥ 合并两中块 → 中带（合并），总面积 72');
      this.audit.add('info', '基准演练完成：西 51/2 + 中合并 45/2 + 东 24 = 72（精确），拓扑无缝校验通过');
      this.bumpAudit();
      return true;
    } finally {
      this.patch({ demoRunning: false });
    }
  }

  /** 运行核心 54 项交付核验（含自动着色 23 项）；带版本守卫，文档在运行期间变更则结果作废不回填。 */
  async runVerification(): Promise<CheckResult[] | null> {
    const rev = this.state.doc.revision;
    this.patch({ busy: true });
    const outcome = await this.jobRunner.submit(rev, async () => {
      await new Promise((r) => setTimeout(r, 120));
      return runAllChecks();
    });
    this.patch({ busy: false });
    if (outcome.status !== 'applied') {
      this.audit.add('stale-job', `核验作业基于 revision ${outcome.revision} 但已有更新作业，结果丢弃`);
      this.bumpAudit();
      return null;
    }
    if (this.state.doc.revision !== rev) {
      this.audit.add(
        'stale-job',
        `核验结果基于 revision ${rev}，当前文档已是 revision ${this.state.doc.revision}：旧几何任务结果不得回填，已丢弃，请重新核验`,
        { revision: rev },
      );
      this.bumpAudit();
      return null;
    }
    this.audit.add('validate', `交付核验完成：${outcome.value.filter((c) => c.pass).length}/${outcome.value.length} 项通过`, { revision: rev });
    this.bumpAudit();
    return outcome.value;
  }

  // ===================== 自动着色会话 =====================

  /** 各区当前颜色（未着色用 null；本工程区域总有 color，保留 null 以兼容外部状态）。 */
  currentColors(): CurrentColorMap {
    const cur: CurrentColorMap = {};
    for (const r of this.state.doc.regions) cur[r.id] = r.color;
    return cur;
  }

  /** 只含 RGB 字符串的当前颜色映射（预览合并且无未着色区时使用）。 */
  private currentRgbMap(): Record<string, string> {
    const cur: Record<string, string> = {};
    for (const r of this.state.doc.regions) cur[r.id] = r.color;
    return cur;
  }

  openColoring(): void {
    const coloring: ColoringSession = { ...this.state.coloring, open: true, busy: false };
    this.patch({ coloring });
    this.audit.add('info', '打开自动着色工作台：邻接由基础共享边地图实时重建（仅正长度共边）', {
      revision: this.state.doc.revision,
    });
    this.bumpAudit();
  }

  closeColoring(): void {
    // 关闭即丢弃全部临时预览，不写 doc、不自动保存
    this.patch({ coloring: closedSession() });
    this.bumpAudit();
  }

  /** 更新规格（目录/K/锁/准则/预算）；规格指纹变化会令旧结果失效并清空预览。 */
  updateColoringSpec(patch: Partial<ColoringSpec>): void {
    const prev = this.state.coloring;
    const spec: ColoringSpec = { ...prev.spec, ...patch };
    const fp = specFingerprint(spec);
    const stale = prev.specFp !== null && fp !== prev.specFp;
    const coloring: ColoringSession = {
      ...prev,
      spec,
      specFp: fp,
      result: stale ? null : prev.result,
      preview: stale ? null : prev.preview,
      manual: stale ? {} : prev.manual,
      previewConflicts: stale ? [] : prev.previewConflicts,
    };
    this.patch({ coloring });
    if (stale) {
      this.audit.add('info', '配色规格已变更（目录 RGB/K/锁/准则）：旧搜索结果与临时预览失效，需重新搜索', {
        revision: this.state.doc.revision,
      });
      void this.persistColoringState();
    }
    this.bumpAudit();
  }

  /** 切换某区锁色（entryId 或 null 解锁）。 */
  toggleColorLock(regionId: string, entryId: string | null): void {
    const locks = { ...this.state.coloring.spec.locks };
    if (entryId === null) delete locks[regionId];
    else locks[regionId] = entryId;
    this.updateColoringSpec({ locks });
  }

  /** 执行完整穷尽搜索（带预算语义）；结果绑定当前地图与规格指纹。 */
  runColoringSearch(): ColoringSearchResult {
    const { doc } = this.state;
    const { spec } = this.state.coloring;
    const result = solveColoring(doc, spec, this.currentColors());
    const coloring: ColoringSession = {
      ...this.state.coloring,
      result,
      mapFp: mapFingerprint(doc),
      specFp: specFingerprint(spec),
      preview: null,
      manual: {},
      previewConflicts: [],
      busy: false,
    };
    this.patch({ coloring });
    const head =
      result.status === 'optimal'
        ? `着色搜索完成（${spec.objective === 'economy' ? '省色优先' : '保旧优先'}）：完整穷尽，实际 ${result.best!.usedColorCount} 色、改 ${result.best!.changeCount} 区，可行候选 ${result.feasibleCount} 个`
        : result.status === 'unsat'
          ? '着色搜索完整穷尽：当前 K 与锁约束下确无可着色方案（0 可行候选）'
          : result.status === 'budget-exhausted'
            ? `着色搜索预算停：已得 ${result.feasibleCount} 个完整可行候选，未宣称最优/无解（见未完范围）`
            : `着色规格无效：${result.specErrors.join('；')}`;
    this.audit.add(result.status === 'invalid-spec' ? 'error' : 'validate', head, { revision: doc.revision });
    this.bumpAudit();
    void this.persistColoringState();
    return result;
  }

  /** 把最优（或预算停时最佳完整可行）候选载入为整体临时预览（不写 doc）。 */
  previewColoringCandidate(): boolean {
    const r = this.state.coloring.result;
    if (!r || !r.best) return false;
    if (this.isColoringStale()) return false;
    const preview = { ...r.best.rgbOf };
    const coloring: ColoringSession = {
      ...this.state.coloring,
      preview,
      manual: {},
      previewConflicts: findConflicts(this.state.doc, preview),
    };
    this.patch({ coloring });
    this.audit.add('info', '已载入候选临时预览（未确认，不会自动保存或改动工程颜色）', { revision: this.state.doc.revision });
    this.bumpAudit();
    return true;
  }

  /** 单区手动临时预览某目录色；返回 false 表示色项不在目录。 */
  previewRegionColor(regionId: string, entryId: string | null): boolean {
    const entry = this.state.coloring.spec.catalog.find((e) => e.id === entryId);
    if (entryId !== null && !entry) return false;
    const manual = { ...this.state.coloring.manual };
    if (entryId === null) delete manual[regionId];
    else manual[regionId] = entry!.rgb;
    const base = this.state.coloring.preview ?? this.currentRgbMap();
    const merged: Record<string, string> = { ...base, ...manual };
    const coloring: ColoringSession = {
      ...this.state.coloring,
      manual,
      previewConflicts: findConflicts(this.state.doc, merged),
    };
    this.patch({ coloring });
    this.bumpAudit();
    return true;
  }

  /** 取消所有临时预览，恢复工程当前颜色显示（预览从未写入 doc）。 */
  clearColoringPreview(): void {
    this.patch({
      coloring: { ...this.state.coloring, preview: null, manual: {}, previewConflicts: [] },
    });
    this.bumpAudit();
  }

  /** 当前预览的逐区 RGB（整体预览 + 手动覆盖）；无预览时返回 null。 */
  effectivePreviewRgb(): Record<string, string> | null {
    const s = this.state.coloring;
    if (!s.preview && Object.keys(s.manual).length === 0) return null;
    return { ...(s.preview ?? this.currentRgbMap()), ...s.manual };
  }

  /** 地图或规格变化后旧结果是否失效（失效则禁止确认/回填）。 */
  isColoringStale(): boolean {
    const s = this.state.coloring;
    if (!s.result) return false;
    return s.mapFp !== mapFingerprint(this.state.doc) || s.specFp !== specFingerprint(s.spec);
  }

  /**
   * 原子确认当前候选：独立重验通过才一次性替换全区颜色（进入撤销栈）；
   * 取消或失败保原色。确认后临时预览清空，会话保持打开以便继续导出。
   */
  confirmColoring():
    | { ok: true; applied: number }
    | { ok: false; message: string } {
    const s = this.state.coloring;
    if (!s.result || !s.result.best) return { ok: false, message: '没有可确认的完整可行候选，请先搜索' };
    if (this.isColoringStale()) {
      this.audit.add('error', '地图或规格已变化，旧候选资格失效，拒绝回填，请重新搜索', { revision: this.state.doc.revision });
      this.bumpAudit();
      return { ok: false, message: '地图/规格已变化，旧候选已失效，请重新搜索后再确认' };
    }
    const assignment = s.result.best.assignment;
    const res = commitColoring(
      this.state.doc,
      assignment,
      {
        catalog: s.spec.catalog,
        maxColors: s.spec.maxColors,
        objective: s.spec.objective,
        locks: s.spec.locks,
      },
      this.currentColors(),
      `OP-UI-COLOR-${Date.now().toString(36)}`,
    );
    if (!res.ok) {
      this.patch({ error: res.error.message });
      this.audit.add('error', `着色确认被拒绝（原稿颜色保留）：${res.error.message}`, { revision: this.state.doc.revision });
      this.bumpAudit();
      return { ok: false, message: res.error.message };
    }
    const past = [...this.state.past, this.state.doc].slice(-HISTORY_LIMIT);
    this.patch({
      doc: res.result.doc,
      past,
      future: [],
      error: null,
      coloring: { ...this.state.coloring, preview: null, manual: {}, previewConflicts: [], mapFp: mapFingerprint(res.result.doc) },
    });
    this.audit.add('op', `自动着色原子确认：改动 ${res.result.applied.length} 区、实际 ${res.result.report.usedColorCount} 色`, {
      revision: res.result.doc.revision,
    });
    for (const ev of res.events) this.audit.add('info', ev.message, { revision: res.result.doc.revision });
    this.bumpAudit();
    this.scheduleAutosave();
    void this.persistColoringState();
    return { ok: true, applied: res.result.applied.length };
  }

  /** 导出 SVG 色稿 + 色映射 JSON；先独立重验，违规时返回 null 由 UI 阻止下载。 */
  buildColoringExport(): ColoringExportBundle | null {
    const s = this.state.coloring;
    if (!s.result || !s.result.best || this.isColoringStale()) return null;
    const bundle = exportColoring(
      this.state.doc,
      {
        catalog: s.spec.catalog,
        maxColors: s.spec.maxColors,
        objective: s.spec.objective,
        locks: s.spec.locks,
      },
      s.result.best.assignment,
      this.currentColors(),
    );
    this.audit.add(
      bundle.report.ok ? 'persist' : 'error',
      bundle.report.ok
        ? `导出色稿：SVG + 色映射 JSON，独立重验通过（${bundle.report.usedColorCount} 色、改 ${bundle.report.changeCount} 区）`
        : '色稿独立重验未通过，已阻止导出',
      { revision: this.state.doc.revision },
    );
    this.bumpAudit();
    return bundle;
  }

  /** 地图变更后使着色会话的旧结果/预览失效（旧候选不得回填新图）。 */
  private invalidateColoringForMapChange(reason: string): void {
    const s = this.state.coloring;
    if (!s.open && !s.result) return;
    const fp = mapFingerprint(this.state.doc);
    if (s.mapFp !== null && fp !== s.mapFp) {
      this.patch({
        coloring: { ...s, result: null, mapFp: fp, preview: null, manual: {}, previewConflicts: [] },
      });
      this.audit.add('stale-job', `${reason}：分区/共享边变化使旧邻接与配色资格失效，旧候选不得回填新图`, {
        revision: this.state.doc.revision,
      });
      void this.persistColoringState();
    }
  }

  /**
   * 把配色规格与搜索结果独立保存到 IndexedDB（地图/规格/结果分别保存）。
   * 临时预览（preview/manual）永不持久化；刷新恢复不把预览当已采用。
   * 经单队列串行化，避免多连接并发写同键乱序（后写必胜）。
   */
  private coloringWriteQueue: Promise<void> = Promise.resolve();
  persistColoringState(): Promise<void> {
    const s = this.state.coloring;
    const snapshot = { spec: s.spec, mapFp: s.mapFp, specFp: s.specFp, result: s.result };
    this.coloringWriteQueue = this.coloringWriteQueue
      .then(async () => {
        try {
          await saveColoringState(snapshot);
        } catch (err) {
          this.audit.add('error', `配色状态持久化失败：${(err as Error).message}`);
          this.bumpAudit();
        }
      });
    return this.coloringWriteQueue;
  }

  /** 刷新后恢复配色状态：按地图/规格指纹重新校验，失配即丢弃；预览一律不恢复。 */
  async restoreColoringState(): Promise<void> {
    interface SavedColoringState {
      spec?: ColoringSpec;
      mapFp?: string | null;
      specFp?: string | null;
      result?: ColoringSearchResult | null;
      savedAt?: string;
    }
    let saved: SavedColoringState | null = null;
    try {
      saved = await loadColoringState<SavedColoringState>();
    } catch {
      return;
    }
    if (!saved || !saved.spec) return;
    const spec = saved.spec;
    const currentMapFp = mapFingerprint(this.state.doc);
    const currentSpecFp = specFingerprint(spec);
    let result = saved.result ?? null;
    // 地图或规格已变化：旧结果资格失效，只恢复规格让用户重搜
    if (result && (saved.mapFp !== currentMapFp || saved.specFp !== currentSpecFp)) {
      this.audit.add('stale-job', '恢复配色状态时发现地图/规格已变化，旧搜索结果丢弃不回填（临时预览也不会恢复）');
      result = null;
    }
    if (result) {
      // JSON 往返后 adjacency.neighbors 的 Set 退化为普通对象，按当前地图整体重建
      result.adjacency = buildAdjacency(this.state.doc);
    }
    const coloring: ColoringSession = {
      open: false,
      spec,
      mapFp: result ? currentMapFp : null,
      specFp: currentSpecFp,
      result,
      preview: null,
      manual: {},
      previewConflicts: [],
      busy: false,
    };
    this.patch({ coloring });
    if (result) this.audit.add('persist', '已恢复配色规格与上次完整搜索结果（临时预览不恢复；地图/规格指纹校验通过）');
    this.bumpAudit();
  }

  async clearPersistedColoringState(): Promise<void> {
    await clearColoringState();
  }
}

export const workbench = new Workbench();

export function useWorkbench(): WorkbenchState {
  return useSyncExternalStore(workbench.subscribe, workbench.getSnapshot, workbench.getSnapshot);
}
