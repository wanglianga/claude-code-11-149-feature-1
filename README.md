# 有理平面分区编辑台 · Rational Subdivision Workbench

一个**纯本地**的平面分区编辑台：React 负责区域清单与交互，TypeScript 核心用
**bigint 精确有理几何**完成全部几何核算，SVG 绘制可选的边/面/顶点，
IndexedDB 保存工程。使用虚构的 12×6 矩形地块，**不连接任何在线地图**。

题目核心约束的落地方式：

- 工作域是有理坐标闭矩形；初始只有一个区域；顶点、边、区域都有稳定身份
  （`V-*` / `E<seq>` / `R-*`，合并/切分的身份删除全部进 `regionGraveyard` 并保留来源）。
- 区域以**有向 CCW 环（稳定顶点 id 序列）**为唯一源数据；共边表每次由环重建，
  边身份经 `edgeRegistry / edgeKeyIndex` 稳定化。外边恰邻 1 区、内边恰邻 2 区且方向相反，
  由 `validateDoc` 强制。
- 切分折线首尾必须精确落在现有边**内部**，切边位置生成共享顶点并**传播插入所有引用该边的环**
  （邻区一起改，T 接处天然切开，不存在“长边跨过 T 点”）。
- 合并要求至少一条正长边且并集拼成**单环无孔**；拖点仅限非域角顶点。
- 任何候选都要通过整包校验（域覆盖恰一次、环简单、面积正、边不交叉/不重叠、
  无零长边、外边无缝铺满域四边、面积守恒、有理探针逐点覆盖）才采用；
  失败一律返回错误并保留原稿。**不使用浮点 epsilon 吸附近点**（指针坐标先精确转回有理数，
  端点用精确正交投影落到被点边上）。
- 点在边上时返回该边及**全部相邻区**，不猜最近区；内部点用精确射线规则；
  面积用有向鞋带和；总面积相等之外另有拓扑多重性 + 外边链接 + 288 个有理探针的实际无缝核验。

---

## 一、本地启动

要求 Node.js ≥ 20（交付环境为 Node 22.14.0 / npm 10.9.2）。

```bash
# 1) 安装依赖（国内网络可使用项目 .npmrc 中配置的 npmmirror 源）
npm install

# 2) 启动开发服务器（默认 http://localhost:5173 ，绑定 0.0.0.0）
npm run dev
```

打开浏览器访问 <http://localhost:5173>。首次进入即载入 **12×6 域、单区域「全域地块」**；
也可以直接点顶栏 **「▶ 基准演练（题目流程）」**，自动按题目规定的六步执行并可逐步撤销。

生产构建与本地预览：

```bash
npm run build     # tsc --noEmit 严格类型检查 + vite 产物到 dist/
npm run preview   # 静态托管 dist，http://localhost:4173
```

## 二、Docker 一键启动（交付物含 Dockerfile / Compose / nginx）

```bash
docker compose up --build      # 构建并启动，访问 http://localhost:8080
# 或
docker build -t rational-subdivision-workbench .
docker run --rm -p 8080:80 rational-subdivision-workbench
```

镜像为多阶段构建：`node:22-alpine` 内 `npm run build`，产物由 `nginx:1.27-alpine`
托管（含 SPA 回退与 gzip）。`docker-compose.yml` 把容器 80 端口映射到宿主 **8080**。

> 说明：本交付所在的隔离沙箱内没有 docker CLI / daemon，因此 Docker 镜像未在该沙箱内实际构建；
> 等价的 `npm run build`（含完整 `tsc` 严格检查）已在沙箱实际执行通过。Dockerfile 与
> `docker-compose.yml` 按标准多阶段流程编写，在装有 Docker 的环境中可直接一键启动。

## 三、测试账号

**本应用无登录、无后端、无测试账号**：所有工程数据只写入浏览器本地 IndexedDB
（库名 `rational-subdivision-workbench`）与用户主动导出的 JSON 文件。
自动化验证也不需要任何账号或网络（依赖已随 `npm install` 安装；`fake-indexeddb`
在测试中提供 IndexedDB 实现）。

- 想快速看到题目规定的完整样例：打开页面后点 **「▶ 基准演练」**。
- 想手动操作：初始工程就是 12×6 单区域，按下文操作手册自行切分/拖点/合并。

## 四、验证方式与本次实际执行结果

所有验证均在本工作区实际执行（2026-12-04，Node v22.14.0）。

| 命令 | 作用 | 实际结果 |
| --- | --- | --- |
| `npm run verify` | 题目规定场景 + 失败用例 + 往返 + IndexedDB 的 **35 项**断言脚本（`scripts/verify-scenario.ts`，tsx 直接运行） | `合计 35 项：通过 35，失败 0` / `VERIFY_RESULT: ALL_PASS` |
| `npm test` | Vitest：核心 38 项（含 31 项核验逐条 + 有理算术 + 版本作业守卫 + 审计计数 + 改名克隆回归）、IndexedDB 往返 1 项、jsdom App 交互 3 项 | `Test Files 3 passed (3)` / `Tests 42 passed (42)` |
| `npm run smoke` | `react-dom/server` 渲染整个 App，捕获组件树渲染期错误 | `SSR_SMOKE: OK（全部关键界面文本存在）` |
| `npm run build` | `tsc --noEmit`（strict + noUnusedLocals）+ `vite build` | 成功；产物 `dist/assets/index-*.js` ≈ 232 kB（gzip ≈ 80 kB）、CSS ≈ 16 kB |

复现：

```bash
npm install
npm run verify   # 退出码 0 表示全部通过；失败时退出码 1 并打印 FAIL 明细
npm test
npm run smoke
npm run build
```

`npm run verify` 覆盖的检查点（与题目逐条对应）：

1. **基准流程六步成功**：12×6 → x=4、x=8 三竖带（各 24）→ 中带 y=3 横分（南/北各 12，
   T 接顶点 `V-MW=(4,3)`、`V-ME=(8,3)` 传播进西带/东带环）→ 拖 `V-MW` 到精确点 `(9/2, 5/2)`
   → 查询所有邻区与中部点的 3 条接边 → 合并两中块。
2. **终态精确面积**：西带 `51/2`、中带（合并）`45/2`、东带 `24`，合计 `72`（== 域面积，
   且 `validateDoc` 的拓扑无缝与 288 个有理探针全部通过）。
3. **各区环边序**与稳定顶点序列逐点一致（断言中给出实际环序列）。
4. **共边表**：4 条当前内边均恰邻两区、方向相反；8 条域外分段各只邻一区并无缝铺满四边。
5. **共边来源链**：`V-B4|V-MW` 为 `split-subdivided`，`fromEdgeId` 指回 x=4 首条竖切边
   `V-B4|V-T4`（`cut-chain`，已退役留档）；合并删除的 `V-ME|V-MW` 保留 `merge-removed` 来源。
6. **邻区查询**：拖点后西带邻南/北、南块邻西/东/北、北块邻西/东/南；`V-MW` 真实接 3 条共边。
7. **身份墓碑**：`R-DOMAIN / R-REST / R-M`（切分替换）与 `R-M-S / R-M-N`（合并删除）
   均有精确面积、后继 id 与来源说明。
8. **失败保原稿**：穿区折线 `(2,0)→(5,3)→(2,6)` 被拒（`interior-outside`/边界交叉），
   文档序列化前后逐字节一致；拖 `V-MW` 到 `(-2,3)`（越界/自交）被整检拒绝；
   拖到与 `V-B4` 重合产生零长边被拒；拖域角 `V-D00` 返回 `corner-fixed`；
   合并不相邻的西/东带返回 `no-shared-edge`。
9. **边界几何**：宽 `1/1000` 的极小有理窄区合法、探针覆盖、面积与点命中正确；
   把 `V-MW` 拖到 `(4,2)` 形成共线连续边后，`(4,5/2)` 精确命中 `V-MW|V-T4`
   并返回西带+北块两侧、`(4,1)` 命中 `V-B4|V-MW` 返回西带+南块，无“最近区”猜测。
10. **源文件往返**：终态与含 `(9/2,5/2)` 的中间版本经 JSON（Rat 序列化为
    `{"__rat_rational__":true,"n":"...","d":"..."}`）保存→读入→`rebuildAndVerify`
    （方向归一、边身份同步、探针覆盖）全部通过；IndexedDB 保存/列表/读回/自动保存/删除往返通过。

应用内 **「✔ 交付核验」** 弹窗会运行同一套核心 31 项检查（带版本守卫：核验期间文档若变更，
旧结果作废并提示，绝不回填）；底部状态栏有当前文档的实时拓扑校验与 revision。

---

## 五、操作手册

### 工具（顶栏切换，快捷键见下）

- **选择**（默认）
  - 点击区域面：选中区域，右侧检查器显示精确面积、环顶点序、血缘与邻区；
    同时真实记录一次邻接查询与相关共边访问（见「审计 / 关系」页）。
  - 点击边（边周围有 20px 宽透明命中条，容易点中）：右侧显示 edgeId、规范键、
    端点精确坐标、长度²、**两侧区域名称/id 与有向方向**、共边来源链；选中边会按两侧区域色
    画出两个反向箭头。点击检查器里的邻区卡片可沿接边跳转。
  - 点击顶点：显示精确坐标、类型与经过的共边；**拖动蓝色非域角顶点**即可局部改边界，
    所有引用该顶点的环与共边同版更新。拖拽中显示候选：绿色提示合法、红色提示首个校验错误；
    合法松手才提交（进入撤销栈），非法松手原稿不动。域四角为黑色方块，固定不可拖。
- **折线分区**
  1. 点击一条边的内部作为起点（系统把指针位置精确投影到该边，得到边上的有理点；点到顶点会提示）。
  2. 点击目标区域**内部**添加折点（可多个；每次用精确射线规则判定必须恰在一个区域内部，
     且整条折线锁定同一目标区）。
  3. 再点击另一条边的内部完成；也可以不添加中间点，直接点另一条边做直线切分
     （系统自动寻找同时包含首尾两边的唯一区域）。
  - `Backspace` 撤销上一点，`Esc` 取消整条草稿。失败时错误弹 toast，**草稿保留**可修改。
- **合并**
  - 依次点击两个共享正长边的区域（清单行也可点选），左侧合并条显示两个选区与是否可合并；
    点 **「合并所选两区」**。若不共边或并集有孔/多环，核心事务拒绝并提示，原稿不变。
    合并后新区域带 `mergedFrom` 来源，旧身份进墓碑与审计注册表，可撤销恢复。

### 工程与数据

- **自动保存**：每次提交（切分/合并/拖点/改名/设色/撤销重做）后 500ms 防抖写入
  IndexedDB 的 `autosave-current`；重开页面自动恢复。
- **💾 保存 IDB**：把当前工程按 `doc.id` upsert 到 `projects` 仓库；
  **📂 已存工程**弹窗可打开/删除命名工程。
- **⬇ 导出 JSON**：下载源工程文件（精确分数 + 域 + 顶点 + 区域环 + 边注册表 + 墓碑 + 操作日志），
  这是可独立读入重建的**源数据**；**⬆ 导入 JSON** 读入后执行 `rebuildAndVerify`
  （环方向归一、边身份同步、全量校验 + 探针），校验不过拒绝载入。
- 区域颜色按**稳定区域 id** 持久化（清单行左侧色点）；区域名可点击改名（不改变 id）。
- **撤销/重做**：顶栏按钮或 `Ctrl/⌘+Z`、`Ctrl/⌘+Shift+Z`、`Ctrl/⌘+Y`（最多 100 步快照）。
- 画布右上有缩放（0.5×–24×、适应），左上显示指针世界坐标的精确分数；底部提示条随工具变化。
- 左侧 **「审计 / 关系」** 页：共边真实访问计数、操作/修补/拒绝/旧作业日志、
  常驻边身份注册表（含退役边与 `fromEdgeId` 来源链）、区域身份墓碑。

### 推荐的手工验收路径（约 1 分钟）

1. 点 **「▶ 基准演练」**，观察六步自动执行（每步都是独立可撤销的历史）。
2. 终态点中部斜接边 `V-ME|V-MW`：检查器显示「内边 · 2 区」、两侧为
   `中带（合并）` 与……（该边已在合并时退役）——请点当前的 `V-B4|V-MW` 或
   `V-MW|V-T4`：可见西带与中带（合并）反向共边及来源链。
3. 切到「审计 / 关系」，查看边访问计数与 `E18 merge-removed`、墓碑记录。
4. 按 `Ctrl+Z` 多次：合并撤销 → 中带·南/北重现；拖点撤销 → `V-MW` 回到 `(4,3)`；
   横切撤销 → 中带恢复为矩形。
5. 点 **「✔ 交付核验」** 看 31 项核心检查全绿；或命令行 `npm run verify` 看 35 项。

---

## 六、代码结构

```
src/
  core/                 # 与 React/DOM 无关的纯 TypeScript 几何与拓扑（可被脚本/测试直接运行）
    rat.ts              # Rat：bigint 分子/分母、归一化、精确比较、double→精确分数
    geom.ts             # 方向/共线/在线段上、线段相交分类、精确射线法、鞋带面积、投影参数
    model.ts            # ProjectDoc / Vertex / Region / EdgeRecord / 墓碑 / 操作日志类型与稳定键
    serialize.ts        # 精确分数 JSON 序列化/反序列化、cloneDoc
    topology.ts         # buildEdgeTable 共边表、syncEdgeRegistry、validateDoc、probeCoverage、
                        # classifyPoint、neighborsOf、edgesAtVertex、rebuildAndVerify
    ops.ts              # splitRegionByPolyline / mergeRegions / propose+commitVertexMove / 元数据
    project.ts          # createInitialProject（默认 12×6 单区域）与调色板
    scenario.ts         # 题目规定的确定性六步基准流程（UI 演练与验证共用）
    verification.ts     # 31 项核心检查（场景断言 + 失败用例 + 往返）
    audit.ts            # AuditLog（真实边访问计数）与 GeometryJobRunner（版本守卫）
    layout.ts           # SVG 显示变换（number 仅用于渲染；指针反算回 Rat）
    index.ts            # 桶导出
  store/
    workbench.ts        # 可观察 store：文档/撤销重做栈/审计/自动保存/演练/核验版本守卫
    idb.ts              # IndexedDB projects + meta(autosave) 封装
  components/
    App.tsx             # 布局与交互编排、快捷键、导入导出
    MapCanvas.tsx       # SVG 画布：面/边/命中条/顶点拖拽/草稿/箭头/网格/缩放
    RegionPanel.tsx     # 区域清单、改名、设色、合并选区
    Inspector.tsx       # 区域/边/顶点检查器、邻区跳转、来源
    AuditPanel.tsx      # 访问计数、日志、边注册表、墓碑
    Modals.tsx          # 已存工程弹窗、核验结果弹窗
    types.ts
  styles.css
  main.tsx
scripts/
  verify-scenario.ts    # npm run verify：35 项断言（含 IndexedDB），退出码即结论
  ssr-smoke.tsx         # npm run smoke：App SSR 渲染冒烟
test/
  workbench.test.ts     # 核心 37 项（含 31 项核验与作业守卫）
  idb.test.ts           # IndexedDB 往返（fake-indexeddb）
  app.dom.test.tsx      # jsdom + 真实 App 的演练/核验/拒绝链路（3 项）
Dockerfile / docker-compose.yml / nginx.conf / .dockerignore
```

## 七、设计说明（题目允许的路线选择）

采用题目给出的**第一种路线**：保存有向区域环、每次重建共边表。跨操作的连接维护少
（切分/合并/拖点都只改环与顶点坐标，共边关系由环序列导出），代价是反复建表——
文档规模为几十个环边，精确 bigint 运算下建表与全量校验均为毫秒级，且拖拽预览走纯函数
`proposeVertexMove`，不污染历史。稳定边身份通过 `edgeKeyIndex: 规范顶点对 → edgeId`
注册表在重建时保持：拖点不改顶点对所以 edgeId 不变；切边产生新分段 edgeId 并写
`split-subdivided / fromEdgeId`；合并删除的共边标 `retired + merge-removed`，记录不删。

**为什么面积相等不够**：校验器同时强制（a）每条共边 1/2 重与方向相反、
（b）单边集合按四条域边做一维区间链接（起点接域角、相邻区间端点精确相等、无缺口无重叠）、
（c）全局边对交叉/共线重叠/非共享 id 接触（未切 T 接）检查、（d）24×12 半格偏移的
288 个有理探针逐点分类（边探针必须被其全部使用区 boundary 命中）。像素上看不见的缝
在精确层会表现为区间缺口或未共享顶点接触，直接判失败。

**旧几何任务不回填**：所有提交使 `doc.revision + 1`；`GeometryJobRunner` 给作业编号，
核验结果返回时若作业已被更新作业取代或文档 revision 已前进，结果判 `stale` 并写审计，
不写入 UI 状态（有专门单测与 DOM 测试覆盖）。

## 八、运行时与环境备注

- 仅使用预装运行时 Node 22（`/opt/node-22/bin/node`）；npm 源为 `https://registry.npmmirror.com`
  （项目 `.npmrc` 已固化）。Python/PostgreSQL/Redis 本任务不需要（持久化按题意用浏览器 IndexedDB）。
- 几何代码不依赖任何第三方库；React/Vite/TypeScript/Vitest 为唯一工程依赖。
- 浏览器要求支持 IndexedDB 与 Pointer Events 的现代浏览器（Chrome/Edge/Firefox/Safari 近期版本）。
