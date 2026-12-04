// @vitest-environment jsdom
/**
 * DOM 级 UI 接线测试：在 jsdom 中挂载真实 App，点击「基准演练」，
 * 验证 React 事件 → Workbench store → core 事务 → 区域清单渲染的完整链路，
 * 并验证撤销/重做与核验弹窗。几何正确性由 workbench.test.ts 的核验断言保证。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import App from '../src/App';
import { workbench } from '../src/store/workbench';
import { splitRegionByPolyline } from '../src/core/ops';
import {
  canonicalInitialDoc,
  stepVertical4,
  stepVertical8,
} from '../src/core/scenario';
import { buildThreeStripePath } from '../src/core/color-scenario';
import { pt } from '../src/core/geom';
import { R } from '../src/core/rat';

class ResizeObserverMock {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('App DOM 交互接线', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverMock;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    // 卸载前显式排空防抖自动保存与配色持久化（在 act 内吸收其 store 补丁）
    await act(async () => {
      await workbench.flushAutosave();
      await workbench.persistColoringState();
    });
    await act(async () => {
      await sleep(80);
    });
    act(() => {
      root.unmount();
    });
    container.remove();
    workbench.jobRunner.invalidate();
  });

  it('初始渲染区域清单；点击基准演练后出现合并中块，撤销回退为四个中块', async () => {
    await act(async () => {
      root.render(<App />);
      await workbench.whenReady();
      await workbench.flushAutosave();
    });
    await act(async () => {
      await sleep(80); // 等待 IndexedDB init
    });

    expect(container.textContent).toContain('全域地块');
    expect(container.textContent).toContain('区域清单');

    const demoBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('基准演练'),
    );
    expect(demoBtn).toBeTruthy();

    await act(async () => {
      demoBtn!.click();
      await sleep(2300); // 演练含 5 个 260ms 步进等待
    });
    await act(async () => {
      await sleep(120);
    });

    expect(workbench.state.doc.regions.map((r) => r.id).sort()).toEqual(
      ['R-E', 'R-MG', 'R-W'].sort(),
    );
    expect(container.textContent).toContain('中带（合并）');
    expect(container.textContent).toContain('西带');
    expect(container.textContent).toContain('东带');
    expect(workbench.audit.entries.some((e) => e.message.includes('基准演练完成'))).toBe(true);
    expect(workbench.audit.edgeAccessCounts.size).toBeGreaterThan(0);

    await act(async () => {
      workbench.undo();
    });
    expect(workbench.state.doc.regions.map((r) => r.id).sort()).toEqual(
      ['R-E', 'R-M-N', 'R-M-S', 'R-W'].sort(),
    );

    await act(async () => {
      workbench.redo();
    });
    expect(workbench.state.doc.regions).toHaveLength(3);
    await act(async () => {
      await workbench.flushAutosave();
    });
  });

  it('核验弹窗运行核心 54 项检查并展示全部通过，可关闭', async () => {
    await act(async () => {
      root.render(<App />);
      await workbench.whenReady();
      await workbench.flushAutosave();
    });
    await act(async () => {
      await sleep(60);
    });

    const verifyBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('交付核验'),
    );
    expect(verifyBtn).toBeTruthy();
    await act(async () => {
      verifyBtn!.click();
      await sleep(2000); // runAllChecks 含多轮探针覆盖
    });
    await act(async () => {
      await sleep(120);
    });
    expect(container.textContent).toContain('全部 54 项核心检查通过');

    const closeBtn = [...container.querySelectorAll('.modal-head button')].find(
      (b) => b.getAttribute('aria-label') === '关闭',
    ) as HTMLButtonElement | undefined;
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn!.click();
    });
    expect(container.querySelectorAll('.modal-backdrop')).toHaveLength(0);
  });

  it('穿区切线经 store 被拒绝：核心返回失败、原稿区域数不变、界面出现拒绝提示', async () => {
    // 先在核心层构造三竖带文档并载入 store（等价于用户走完前两步）
    let doc = canonicalInitialDoc();
    const r1 = stepVertical4(doc);
    if (!r1.ok) throw new Error(r1.error.message);
    doc = r1.doc;
    const r2 = stepVertical8(doc);
    if (!r2.ok) throw new Error(r2.error.message);
    doc = r2.doc;
    workbench.loadDoc(doc, 'DOM 测试载入三竖带');

    const badPoly = [pt(R(2), R(0)), pt(R(5), R(3)), pt(R(2), R(6))];
    const coreBad = splitRegionByPolyline(doc, { regionId: 'R-W', points: badPoly });
    expect(coreBad.ok).toBe(false);

    await act(async () => {
      root.render(<App />);
      await workbench.whenReady();
      await workbench.flushAutosave();
    });
    await act(async () => {
      await sleep(60);
    });

    const countBefore = workbench.state.doc.regions.length;
    let res: ReturnType<typeof workbench.split>;
    await act(async () => {
      res = workbench.split({ regionId: 'R-W', points: badPoly, opId: 'OP-DOM-BAD' });
    });
    expect(res!.ok).toBe(false);
    expect(workbench.state.doc.regions.length).toBe(countBefore);

    await act(async () => {
      await sleep(60);
    });
    expect(container.textContent).toContain('拒绝');
    await act(async () => {
      await sleep(600); // 等 loadDoc 的 500ms 自动保存定时器落定，避免 act 泄漏
    });
  });

  it('自动着色：打开工作台→穷尽搜索→临时预览不改工程→原子确认改色→取消/失败保原色', async () => {
    workbench.loadDoc(buildThreeStripePath(), 'DOM 着色测试载入三竖条');
    await act(async () => {
      root.render(<App />);
      await workbench.whenReady();
      await workbench.flushAutosave();
    });
    await act(async () => {
      await sleep(60);
    });

    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('自动着色'));
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
      await sleep(40);
    });
    expect(container.textContent).toContain('分区自动着色');

    const searchBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('完整穷尽搜索')) as HTMLButtonElement;
    await act(async () => {
      searchBtn.click();
      await sleep(60);
    });
    // 省色优先最优：2 色、改 1 区
    expect(container.textContent).toContain('完整穷尽得最优候选');
    expect(workbench.state.coloring.result?.best?.usedColorCount).toBe(2);
    expect(workbench.state.coloring.result?.best?.changeCount).toBe(1);

    // 预览候选：工程颜色不变
    const originalColors = workbench.state.doc.regions.map((x) => `${x.id}:${x.color}`).join('|');
    const previewBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('预览候选')) as HTMLButtonElement;
    await act(async () => {
      previewBtn.click();
      await sleep(40);
    });
    expect(workbench.effectivePreviewRgb()).not.toBeNull();
    expect(workbench.state.doc.regions.map((x) => `${x.id}:${x.color}`).join('|')).toBe(originalColors);

    // 原子确认
    const confirmBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('原子确认')) as HTMLButtonElement;
    await act(async () => {
      confirmBtn.click();
      await sleep(60);
    });
    const after = Object.fromEntries(workbench.state.doc.regions.map((x) => [x.id, x.color]));
    expect(after['R-S1']).toBe('#e03131');
    expect(after['R-S2']).toBe('#1c7ed6');
    expect(after['R-S3']).toBe('#e03131');
    // 确认进入撤销栈，可回退原色
    await act(async () => {
      workbench.undo();
    });
    await act(async () => {
      await sleep(600); // 等确认触发的 500ms 自动保存定时器落定，避免 act 泄漏
    });
    expect(workbench.state.doc.regions.map((x) => `${x.id}:${x.color}`).join('|')).toBe(originalColors);
  });

  it('三邻接环 K=2 演示完整穷尽无解，界面明确提示确无可着色方案', async () => {
    workbench.loadDoc(buildThreeStripePath(), 'DOM 无解演示前置载入');
    await act(async () => {
      root.render(<App />);
      await workbench.whenReady();
      await workbench.flushAutosave();
    });
    await act(async () => {
      await sleep(40);
    });
    await act(async () => {
      ([...container.querySelectorAll('button')].find((b) => b.textContent?.includes('自动着色')) as HTMLButtonElement).click();
    });
    const demoBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('三邻接环')) as HTMLButtonElement;
    await act(async () => {
      demoBtn.click();
      await sleep(40);
    });
    const searchBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('完整穷尽搜索')) as HTMLButtonElement;
    await act(async () => {
      searchBtn.click();
      await sleep(60);
    });
    expect(workbench.state.coloring.result?.status).toBe('unsat');
    expect(workbench.state.coloring.result?.exhaustive).toBe(true);
    expect(container.textContent).toContain('确无可着色方案');
    // 无解时没有最优候选，原子确认按钮不渲染（不能确认空方案）
    const confirmBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('原子确认'));
    expect(confirmBtn).toBeUndefined();
    await act(async () => {
      await sleep(650); // 等 loadDoc 的自动保存定时器与 IndexedDB 写队列落定
    });
  });
});
