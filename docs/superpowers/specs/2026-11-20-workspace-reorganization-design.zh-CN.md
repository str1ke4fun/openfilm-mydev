---
id: SPEC-008
type: spec
status: 草案
implementation: 部分实现（releases/assets 已迁移，2026-12-05）
date: 2026-11-20
related: []
---

# OpenFilm 工作区整理（Superpowers 约定）设计

> **实现进展（2026-12-05 回填）**：部分实现。`docs/superpowers/`（specs / research / plans / templates）、稳定 ID 与总索引、`scripts/check-docs.mjs`、根 `CLAUDE.md` / `AGENTS.md`、`.gitignore` 的 `.worktrees/` 均已落地。**路径迁移已收口**：`docs/releases/` → `docs/ops/releases/`，logo/预览图/按钮 → `docs/assets/`（22 个根 README 与 `CONTRIBUTING.md` 的图片引用同步），`.github/workflows/custom-release.yml` 的 4 处 release notes 路径同一次改到 `docs/ops/releases/`，`CLAUDE.md` 的目录地图与 §6 与事实一致；`pnpm check:docs` 通过，README 图片目标全部存在。未做：根目录遗留文档（`docs/design/`、`docs/openfilm-*.md`、`docs/dsh-next.zh-CN.md`）的归档；它们是历史副本，归档需要单独确认。
>
> 状态：草案，待确认  
> 范围：仓库文档结构、文档索引与交叉引用、根目录与 .gitignore、开发约定文件  
> 不做：不改产品代码行为；不重写文档结论；不删除任何代码或缓存数据；不移动 `setup/`、`patches/`、`skills/`、`apps/`、`packages/`

## 0. 结论

1. **文档全部迁入 `docs/superpowers/`**：设计/需求进 `specs/`，调研/复盘进 `research/`，实施计划进 `plans/`，模板进 `templates/`。
2. **重建交叉引用体系**：每份文档有稳定 ID（`SPEC-xxx` / `RES-xxx` / `OPS-xxx`），相对链接带 ID 文本，总索引 `docs/superpowers/README.md` 是唯一入口，`scripts/check-docs.mjs` 在 CI 里校验链接、ID 唯一性和索引覆盖。
3. **交付/运维文档独立**：`docs/releases/` → `docs/ops/releases/`；品牌图片 → `docs/assets/`；`setup/`、`patches/` 留在根目录（它们是交付件和构建输入，不是文档）。
4. **新增工作区约定文件**：根目录 `CLAUDE.md`（命令、目录地图、superpowers 流程、分支/worktree、发布约束），`AGENTS.md` 一行指向它；`.gitignore` 增加 `.worktrees/` 和 Windows 本地缓存。
5. **迁移一次性完成、可回滚**：先备份 `docs/` 和将被改引用的文件，再用映射表整体移动并重写引用，最后用链接检查器和全仓库 grep 验收。迁移后不保留旧路径别名。

## 1. 背景与目标

### 1.1 背景

仓库是 OpenFilm 0.4.0 的定制 fork，后续开发在 WSL 侧进行。`docs/` 下积累了 17 份讨论、调研、设计和交付文档，彼此按路径大量交叉引用；同时没有任何 `CLAUDE.md`、`docs/superpowers/` 或 worktree 约定。直接用 superpowers 工作流开发时，spec/plan 没有固定落点，agent 每次都要重新读一堆散落的文档。

### 1.2 目标

1. 让“设计 → 计划 → 实施”在仓库里有固定位置和固定命名。
2. 让任何一份文档都能从 `docs/superpowers/README.md` 找到，且被引用时不会因为重命名而断链。
3. 让新会话的 agent 读 `CLAUDE.md` 就能知道项目命令、目录地图、文档流程和发布约束。
4. 让 Windows 侧打包和 GitHub Actions 的既有路径继续可用。
5. 迁移后仓库里不出现“新旧两套路径”。

### 1.3 非目标

- 不改 `apps/`、`packages/`、`scripts/` 的代码逻辑。
- 不改文档的技术结论、不翻译、不合并内容；只改元数据、路径和索引。
- 不移动 `setup/`、`patches/`、`skills/`、`docs/buttons/` 之外的产品资源；`setup/` 和 `patches/` 是交付件/构建输入。
- 不在本次改动里删除 `.dev/`、`node_modules/`、`.pnpm-store/` 等缓存；只把它们写进 `.gitignore`，删除是单独的、需确认的清理步骤。
- 不把仓库从 `/mnt/<drive>/openfilm` 移到 WSL ext4；Windows 侧还要跑 NSIS 打包。WSL 里用 git worktree 隔离开发。

### 1.4 反目标

- 迁移后仍有人按 `docs/design/...` 或 `docs/openfilm-...` 找文件。
- `docs/superpowers/README.md` 与各文档正文出现两份互相矛盾的索引。
- `custom-release.yml` 指向不存在的 release notes 模板。
- README 的品牌图片在新路径下 404。

## 2. 现状与约束（证据）

| 事实 | 证据 |
| --- | --- |
| 没有指令文件 | `ls CLAUDE.md AGENTS.md` 均不存在；无 `.claude/` |
| 文档分三类 | 规格：`docs/openfilm-custom-client.zh-CN.md` + `docs/design/` 6 份；调研：`docs/openfilm-agent-*.md`、`docs/openfilm-capability-*.md`、`docs/openfilm-cli-*.md`、`docs/openfilm-roadmap.zh-CN.md`、`docs/openfilm-agent-ooda-r.html`、`docs/dsh-next.md`；交付：`docs/releases/TEMPLATE.md` |
| 交叉引用以路径文本为主 | 约 98 处 `docs/...` 提及 + 大量裸文件名，但 `docs/` 下只有 7 个 Markdown 链接，且没有文档之间的链接；`setup/README.md`、`docs/openfilm-custom-client...`、各 design 文档互引 |
| 发布流水线依赖旧路径 | `.github/workflows/custom-release.yml:147,148,171,172` 使用 `docs/releases/${VERSION}.md` 和 `docs/releases/TEMPLATE.md` |
| README 依赖品牌图片 | 24 个 `README*.md` 引用 `docs/logo-light.svg`、`docs/logo-dark.svg`、`docs/buttons/*`、`docs/openfilm.webp`；`CONTRIBUTING.md:58` 描述 `docs/` 为 README 图片 |
| `patches/README.md` 引用变更说明 | `patches/README.md` 回滚命令里 `rm ... docs/dsh-next.md` |
| 根缓存已在本地忽略 | `.git/info/exclude` 忽略 `.corepack/`、`.electron/`、`.esbuild/`、`.localappdata/`、`.npm-cache/`、`.tmp-esbuild.exe`；`.dev/`、`.pnpm-store/`、`node_modules/` 在 `.gitignore` |
| `.worktrees/` 未忽略 | `git check-ignore .worktrees` 返回未忽略 |
| CI 的 “words only” 规则按 `docs/` 前缀跳过测试 | `.github/workflows/ci.yml:30`，迁移后路径仍在 `docs/` 下，规则不受影响 |
| 文档日期 | 各文档头部日期均为 2026-11-20；迁移命名统一用这一天 |

## 3. 目标结构

```text
openfilm/
├─ CLAUDE.md                         # 新增：项目命令、地图、superpowers 流程
├─ AGENTS.md                         # 新增：一行指向 CLAUDE.md
├─ .gitignore                        # 修改：.worktrees/ + Windows 缓存
├─ docs/
│  ├─ assets/
│  │  ├─ logo-light.svg
│  │  ├─ logo-dark.svg
│  │  ├─ openfilm.webp
│  │  └─ buttons/*.svg
│  ├─ ops/
│  │  └─ releases/
│  │     └─ TEMPLATE.md
│  └─ superpowers/
│     ├─ README.md                   # 英文指针（3 行），指向 README.zh-CN.md
│     ├─ README.zh-CN.md             # 唯一总索引：ID / 路径 / 类型 / 状态 / 关联
│     ├─ plans/
│     │  └─ README.md                # 计划命名与执行约定（英文，短）
│     ├─ research/
│     │  ├─ 2026-11-20-agent-tools-report.zh-CN.md
│     │  ├─ 2026-11-20-capability-boundary-analysis.zh-CN.md
│     │  ├─ 2026-11-20-agent-journey-gap-vs-jianying.zh-CN.md
│     │  ├─ 2026-11-20-agent-editing-atomic-model.zh-CN.md
│     │  ├─ 2026-11-20-agent-run-project-wingman.zh-CN.md
│     │  ├─ 2026-11-20-agent-model-integration-experiments.zh-CN.md
│     │  ├─ 2026-11-20-cli-filmhtml-atomic-contract.zh-CN.md
│     │  ├─ 2026-11-20-agent-ooda-r.zh-CN.html
│     │  └─ 2026-11-20-dsh-next-agent-change.zh-CN.md
│     ├─ specs/
│     │  ├─ 2026-11-20-custom-client-design.zh-CN.md
│     │  ├─ 2026-11-20-install-flow-design.zh-CN.md
│     │  ├─ 2026-11-20-harness-providers-design.zh-CN.md
│     │  ├─ 2026-11-20-media-providers-design.zh-CN.md
│     │  ├─ 2026-11-20-media-provider-contract-design.zh-CN.md
│     │  ├─ 2026-11-20-clip-perception-design.zh-CN.md
│     │  ├─ 2026-11-20-novice-onboarding-design.zh-CN.md
│     │  ├─ 2026-11-20-roadmap.zh-CN.md
│     │  ├─ 2026-11-20-workspace-reorganization-design.zh-CN.md
│     │  └─ examples/
│     │        ├─ providers.catalog.example.json
│     │        └─ media.catalog.example.json
│     └─ templates/
│        └─ requirement-design.zh-CN.md
├─ patches/                          # 不动（构建输入）
├─ setup/                            # 不动（交付件）
├─ skills/                           # 不动（产品 skill）
├─ apps/ packages/ scripts/          # 不动
└─ .github/workflows/custom-release.yml  # 只改 docs 路径
```

## 4. 文件映射

### 4.1 规格（`docs/superpowers/specs/`）

| ID | 新路径 | 原路径 | 说明 |
| --- | --- | --- | --- |
| SPEC-000 | `2026-11-20-custom-client-design.zh-CN.md` | `docs/openfilm-custom-client.zh-CN.md` | 总设计 + R-xxx 登记 + ADR |
| SPEC-001 | `2026-11-20-install-flow-design.zh-CN.md` | `docs/design/install-flow.zh-CN.md` | 安装与首次运行 |
| SPEC-002 | `2026-11-20-harness-providers-design.zh-CN.md` | `docs/design/harness-providers.zh-CN.md` | LLM/harness provider |
| SPEC-003 | `2026-11-20-media-providers-design.zh-CN.md` | `docs/design/media-providers.zh-CN.md` | 媒体 provider 总览 |
| SPEC-004 | `2026-11-20-media-provider-contract-design.zh-CN.md` | `docs/design/media-provider-contract.zh-CN.md` | 媒体 provider 实现契约 |
| SPEC-005 | `2026-11-20-clip-perception-design.zh-CN.md` | `docs/design/clip-perception.zh-CN.md` | 素材感知（R-503） |
| SPEC-006 | `2026-11-20-novice-onboarding-design.zh-CN.md` | `docs/design/novice-onboarding.zh-CN.md` | 非专业用户引导 |
| SPEC-007 | `2026-11-20-roadmap.zh-CN.md` | `docs/openfilm-roadmap.zh-CN.md` | 路线图与差距优先级 |
| SPEC-008 | `2026-11-20-workspace-reorganization-design.zh-CN.md` | 本文 | 工作区整理 |

### 4.2 调研 / 复盘（`docs/superpowers/research/`）

| ID | 新路径 | 原路径 |
| --- | --- | --- |
| RES-001 | `2026-11-20-agent-tools-report.zh-CN.md` | `docs/openfilm-agent-tools-report.zh-CN.md` |
| RES-002 | `2026-11-20-capability-boundary-analysis.zh-CN.md` | `docs/openfilm-capability-boundary-analysis.zh-CN.md` |
| RES-003 | `2026-11-20-agent-journey-gap-vs-jianying.zh-CN.md` | `docs/openfilm-agent-journey-gap-vs-jianying.zh-CN.md` |
| RES-004 | `2026-11-20-agent-editing-atomic-model.zh-CN.md` | `docs/openfilm-agent-editing-atomic-model.zh-CN.md` |
| RES-005 | `2026-11-20-agent-run-project-wingman.zh-CN.md` | `docs/openfilm-agent-run-project-wingman.zh-CN.md` |
| RES-006 | `2026-11-20-agent-model-integration-experiments.zh-CN.md` | `docs/openfilm-agent-model-integration-experiments.zh-CN.md` |
| RES-007 | `2026-11-20-cli-filmhtml-atomic-contract.zh-CN.md` | `docs/openfilm-cli-filmhtml-atomic-contract.zh-CN.md` |
| RES-008 | `2026-11-20-agent-ooda-r.zh-CN.html` | `docs/openfilm-agent-ooda-r.html` |
| RES-009 | `2026-11-20-dsh-next-agent-change.zh-CN.md` | `docs/dsh-next.md` |

> 说明：调研/复盘不是“已批准的 spec”，所以放 `research/` 而不是 `specs/`。它们仍然完全迁入 `docs/superpowers/`，并由同一索引和链接检查器管理。若你要求字面意义上“全部放进 specs/”，只需把本表目标目录改为 `specs/`，索引和检查器不变。

### 4.3 模板、示例、运维、图片

| 新路径 | 原路径 |
| --- | --- |
| `docs/superpowers/templates/requirement-design.zh-CN.md` | `docs/design/REQUIREMENT-TEMPLATE.md` |
| `docs/superpowers/specs/examples/providers.catalog.example.json` | `docs/design/providers.catalog.example.json` |
| `docs/superpowers/specs/examples/media.catalog.example.json` | `docs/design/media.catalog.example.json` |
| `docs/ops/releases/TEMPLATE.md` | `docs/releases/TEMPLATE.md` |
| `docs/assets/logo-light.svg` | `docs/logo-light.svg` |
| `docs/assets/logo-dark.svg` | `docs/logo-dark.svg` |
| `docs/assets/openfilm.webp` | `docs/openfilm.webp` |
| `docs/assets/buttons/*.svg` | `docs/buttons/*.svg` |
| `docs/superpowers/README.zh-CN.md` | 由 `docs/design/README.md` 重写而来（中文总索引） |
| `docs/superpowers/README.md` | 新增（英文指针，3 行） |
| `docs/superpowers/plans/README.md` | 新增（英文，计划命名与执行约定） |

`docs/design/` 与 `docs/releases/` 在迁移完成后删除空目录；`docs/buttons/` 同理。

### 4.4 补丁队列与迁移的关系

`patches/0001-dsh-next-agent.patch` 里包含 `docs/dsh-next.md` 的 `new file` diff，且 `patches/README.md` 记录了它的 SHA-256。处理方式：

- **不重新生成补丁**。它是针对基线 `715c3a6` 的冻结 diff，重新生成会改 SHA、破坏“在干净 worktree 上验证”的记录。
- 把补丁应用到基线时，它仍会创建 `docs/dsh-next.md`；这是基线应有的样子。迁移是在基线+补丁之上再移动文件。
- `patches/README.md` 的回滚段加一句说明：在基线+补丁的树上文件是 `docs/dsh-next.md`；在已迁移的树上是 `docs/superpowers/research/2026-11-20-dsh-next-agent-change.zh-CN.md`。
- 验收 grep 排除 `patches/`（见 8.1）。

## 5. 交叉引用体系

### 5.1 文档 ID

- 规格：`SPEC-000` … `SPEC-008`；调研：`RES-001` … `RES-009`；运维：`OPS-001`；模板：`TPL-001`；示例：`EX-001`、`EX-002`。
- ID 一旦分配不复用；文档被推翻时保留文件，在 frontmatter 写 `status: 已推翻`，在 `related` 写替代它的 ID。
- R-xxx 需求编号继续只在 `SPEC-000` §8 登记，不改段、不复用。

### 5.2 Frontmatter

每份 `specs/`、`research/`、`ops/` 下的文档在文件头加 YAML frontmatter：

```yaml
---
id: SPEC-005
type: spec            # spec | research | ops | template | example
status: 调研中        # 草案 | 待审 | 已定 | 调研中 | 已推翻 | 参考
date: 2026-11-20
related: [R-503, SPEC-002, RES-002]
---
```

原有的 `> 状态 / 关联 / 日期` 引用块：纯元数据的删除，含正文说明的保留在 frontmatter 之后。GitHub 会把 frontmatter 渲染成表格，不影响阅读。

**例外（检查器同样遵守）：**

- **HTML**（`RES-008`）：在 `<head>` 里加 `<meta name="doc-id" content="RES-008">`、`<meta name="doc-status" content="调研中">`，不加 YAML；检查器对 HTML 读 meta。
- **JSON 示例**（`EX-001`、`EX-002`）：不能带 frontmatter；ID 只登记在索引表，检查器跳过 `.json` 的 frontmatter 要求。
- **交付模板**（`OPS-001`，`docs/ops/releases/TEMPLATE.md`）：会被 `custom-release.yml` 原样复制成 release notes，不能带 frontmatter；ID 只登记在索引表，检查器把该文件排除在 frontmatter 要求之外。

### 5.3 总索引 `docs/superpowers/README.zh-CN.md`

唯一入口（`README.md` 是三行英文指针，指向它），包含：

1. 状态图例和阅读顺序。
2. 全量表格：`ID | 文档 | 类型 | 状态 | 关联需求 / 文档`。
3. superpowers 工作流：brainstorm → 写 spec → 写 plan → 执行 → 评审；spec/plan 的命名和落点。
4. 文档约定：证据要落到文件/命令/实测；设计文档不直接改代码；新需求先登记 R-xxx；迁移/重命名后跑 `pnpm docs:check`。
5. R-xxx 分段表（从旧 `docs/design/README.md` 保留）。
6. 链接到 `docs/ops/releases/`、`docs/assets/`、根 `CLAUDE.md`。

`docs/superpowers/plans/README.md` 说明：计划文件名 `YYYY-MM-DD-<feature>.md`，必须带 spec 路径、任务清单、验证命令；执行方式按 superpowers 的 subagent-driven 或 inline。该文件用英文，避免 `audit:public` 的 CJK 规则（见 10 节语言决策）。

### 5.4 正文引用写法

- 文档之间：`[SPEC-005 剪片感知](../specs/2026-11-20-clip-perception-design.zh-CN.md)`。
- 同一目录：`[SPEC-002 Harness Provider](2026-11-20-harness-providers-design.zh-CN.md)`。
- 需求号保持纯文本 `R-503`；索引表负责映射到文档。
- 代码路径、外部 URL、项目内非文档路径保持原样。

### 5.5 链接检查器 `scripts/check-docs.mjs`

零依赖 Node 脚本，做四件事：

1. 扫描 `docs/**/*.md` 和 `docs/**/*.html` 的相对链接，去掉 `#anchor` 后解析目标，报告不存在的目标。
2. 校验 `specs/`、`research/` 下每份文档都有 ID：Markdown 读 frontmatter，HTML 读 `<meta name="doc-id">`，JSON 和 `ops/releases/TEMPLATE.md` 只要求出现在索引表；ID 全局唯一。
3. 校验这些文档都出现在 `docs/superpowers/README.zh-CN.md` 的索引表里（按文件名匹配）。
4. 校验索引里列出的路径都真实存在。

外部链接（`http://`、`https://`、`mailto:`）跳过；绝对路径 `/...` 跳过。退出码：0 通过，1 有错误。输出按文件分组。

配套：

- `scripts/check-docs.test.mjs`：用临时目录 fixture 测“有效链接 / 断链 / 外部链接忽略 / anchor 忽略 / ID 重复 / 索引缺失”。
- `package.json` 增加 `"docs:check": "node scripts/check-docs.mjs"`。
- `.github/workflows/docs.yml`：`pull_request` 和 `push` 到 `main` 时 `node scripts/check-docs.mjs`（不需要 pnpm install）。

### 5.6 现有引用的转换范围

现状是“路径文本为主、Markdown 链接几乎没有”。全部转成 `[SPEC-xxx](...)` 约 150 处，改动大、噪声高，而且很多只是句子里的举例。采用分层处理：

- **导航性引用必须转成链接**：索引表、“关联 / 相关文档 / 依据”段落、正文里明确的“见 `某文档`”。这些是读者真正会点的边。
- **行内代码里的路径只更新字符串**：例如 `docs/design/clip-perception.zh-CN.md` 改为 `docs/superpowers/specs/2026-11-20-clip-perception-design.zh-CN.md`，不强行改成链接。
- **裸文件名**（如 `openfilm-agent-run-project-wingman.zh-CN.md`）统一改为新文件名；在“关联”段落里同时补全相对链接。
- 链接检查器验证所有 Markdown 链接；旧路径 grep 兜住行内代码的遗漏。

这样既有一张可验证的文档图，又不会为了“全链接”把正文改得不可读。

## 6. 根目录与开发约定

### 6.1 `CLAUDE.md`

内容分节：

1. 项目是什么：OpenFilm 定制 fork，基线 0.4.0 / `715c3a6`，Windows 打包，WSL 开发。
2. 常用命令：`pnpm install`、`pnpm test`、`pnpm typecheck`、`pnpm dev`、`pnpm dev:desktop`、`pnpm build`、`pnpm docs:check`。
3. 目录地图：`apps/desktop`、`packages/openfilm`、`packages/shared`、`skills/openfilm`、`patches/`、`setup/`、`docs/superpowers/`、`docs/ops/`、`docs/assets/`。
4. superpowers 工作流：先 brainstorm，spec 写 `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.zh-CN.md`；plan 写 `docs/superpowers/plans/YYYY-MM-DD-<topic>.md`；执行用 subagent-driven 或 inline；调研进 `research/`；每份新文档在索引登记 ID。
5. 分支 / worktree：`feat/R-xxx-*`、`fix/R-xxx-*`、`release/<version>`；worktree 放 `.worktrees/<branch>`；基线测试通过再开工。
6. 发布约束：`patches/` 是构建输入，`setup/` 进交付包，`.github/workflows/custom-release.yml` 直接引用 `docs/ops/releases/`；移动这些路径必须同步改 workflow。
7. 文档约束：中文文档、代码/注释英文；不提交密钥；`docs:check` 必须通过。
8. 常见坑：`/mnt/d` 上 pnpm 较慢；Windows 侧打包与 WSL 开发共用同一 checkout；不要提交 `.dev/`、`.pnpm-store/`、`.tmp-esbuild.exe`。
9. 语言与审计：`audit:public` 把非 `*.zh-CN.md` 文件里的中文当成公开风险。新增导航/指令文件默认用英文；中文正文放 `*.zh-CN.md`。若选择全中文，按 10 节方案 B 加 `ALLOWED` 例外。

`AGENTS.md`：三行以内，说明“项目约定见 `CLAUDE.md`；文档入口 `docs/superpowers/README.zh-CN.md`”。

### 6.2 `.gitignore`

新增：

```gitignore
# worktrees (superpowers)
.worktrees/

# local Windows tooling caches (WSL + Windows share this checkout)
.corepack/
.electron/
.esbuild/
.localappdata/
.npm-cache/
.tmp-esbuild.exe
```

`.dev/`、`.pnpm-store/`、`node_modules/` 已有，不动。

## 7. 迁移步骤（高层）

1. 备份：`tar -czf /tmp/openfilm-docs-backup-$(date +%s).tar docs setup patches .github .gitignore README*.md CONTRIBUTING.md`。
2. 建目录：`docs/superpowers/{specs,research,plans,templates}`, `docs/ops/releases`, `docs/assets/buttons`。
3. 按第 4 节映射移动文件；tracked 图片用 `git mv`，untracked 文档用 `mv`。
4. 写新 `docs/superpowers/README.md`、`docs/superpowers/plans/README.md`、`CLAUDE.md`、`AGENTS.md`。
5. 用映射表批量重写全仓库引用（Markdown、`setup/README.md`、`patches/README.md`、`CONTRIBUTING.md`、`README*.md`、`.github/workflows/custom-release.yml`）。
6. 给每份 spec/research/ops 文档加 frontmatter；删除纯元数据引用块。
7. 写 `scripts/check-docs.mjs` 和测试，跑通；加 `docs:check` 和 `docs.yml`。
8. 删除空目录 `docs/design/`、`docs/releases/`、`docs/buttons/`。
9. 验收（第 8 节），报告结果。

## 8. 验收与测试

### 8.1 自动

- `pnpm docs:check`：0 broken links、0 duplicate IDs、索引覆盖全部 spec/research。
- `node --test scripts/check-docs.test.mjs`：全部通过。
- `git grep -nE "docs/design/|docs/openfilm-|docs/dsh-next\\.md|docs/releases/|docs/logo-|docs/buttons/" -- ':!docs/superpowers/specs/2026-11-20-workspace-reorganization-design.zh-CN.md' ':!patches/'`：无结果。设计文档本身保存旧→新映射，`patches/` 保存冻结的历史 diff，两者都排除；除此之外任何旧路径都是迁移遗漏。
- `test -f docs/ops/releases/TEMPLATE.md && test -f setup/README.md && test -f setup/preflight.ps1`：通过。
- `node -e "JSON.parse(require('fs').readFileSync('package.json'))"`：通过。
- YAML 工作流人工检查：`custom-release.yml` 的 4 处路径都存在。

### 8.2 手工

- [ ] GitHub 上 `docs/superpowers/README.zh-CN.md` 的表格链接可点。
- [ ] 任一 `README*.md` 的 logo/按钮/预览图在新路径下正常显示。
- [ ] `docs/superpowers/specs/2026-11-20-custom-client-design.zh-CN.md` 中所有 `docs/design/...` 引用已指向新文件。
- [ ] `setup/README.md` 的“相关文档”链接可点。
- [ ] `patches/README.md` 的回滚命令指向新的 DSH NEXT 变更说明。
- [ ] `git status` 只显示预期的移动、新增和修改。

### 8.3 回归

- `pnpm --filter @openfilm/desktop test`：45 个测试通过（文档迁移不应影响，但确认桌面端测试不受路径改动影响）。
- `pnpm typecheck`：通过（可选；若耗时过长可只跑桌面端）。

## 9. 回滚

当前多数文档、`setup/`、`patches/`、`custom-release.yml` 还是未跟踪文件，不能依赖 `git revert` 兜底。回滚以备份为准：

1. 迁移前打包：`tar -czf /tmp/openfilm-docs-backup-$(date +%s).tar docs setup patches .github README*.md CONTRIBUTING.md .gitignore`。
2. 中途失败或结果不对：解包覆盖上述路径即可回到迁移前状态。
3. 已跟踪的 15 张图片用 `git mv` 移动；如果用户要求提交，提交前/后各一个 commit，`git revert` 才能作为第二重回滚。
4. 本次默认不提交；迁移脚本和映射表保留在计划文档里，支持反向执行。

## 10. 开放问题

| 问题 | 影响 | 默认决定 |
| --- | --- | --- |
| **语言与 `audit:public`**：新增的 `CLAUDE.md`、索引、计划说明用英文还是中文？ | 决定文件名（`README.md` vs `README.zh-CN.md`）、是否改 `scripts/audit-public.mjs` | 方案 A（推荐）：导航/指令文件用英文，中文正文放 `README.zh-CN.md`，不改脚本；`setup/README.md`、`patches/README.md` 等既有中文文件仍会被审计标记，属既有问题。方案 B：全中文，在 `ALLOWED` 加例外（改脚本数据）。方案 C：接受审计红 |
| 调研/复盘是否字面放进 `specs/`？ | 影响目录结构和索引分类 | 放 `research/`；specs 只放设计/需求。若坚持字面全部进 specs，改 4.2 表的目标目录即可 |
| 是否提交/推送本次迁移？ | 决定回滚方式和交付单元 | 默认不提交；需要时先在迁移前打一个 snapshot commit，再提交迁移 |
| 品牌图片是否移动？ | 24 个 README 的 6 类路径要改 | 移动，统一到 `docs/assets/`；由检查器 + 手工冒烟兜底 |
| 根缓存是否删除？ | 释放约 2GB，但属于破坏性操作 | 本次只写 `.gitignore`，不删除；清理单独确认后执行 |
| 是否把 `setup/`、`patches/` 也收进 `docs/ops/`？ | 会改动发布流水线和交付包结构 | 不动；它们是构建输入/交付件，不是文档 |
| 仓库是否迁到 WSL ext4？ | 影响 Windows 打包路径 | 不迁；保留 `/mnt/<drive>/openfilm` |
| 补丁里的旧路径是否重新生成？ | 影响 SHA-256 和基线验证 | 不重新生成；补丁保持冻结，迁移叠加在基线+补丁之上（见 4.4） |
| 是否把所有行内路径都改成链接？ | 影响改动量（约 150 处）和可读性 | 只转导航性引用；行内代码只更新字符串（见 5.6） |

## 11. 变更记录

| 日期 | 变更 | 原因 |
| --- | --- | --- |
| 2026-11-20 | 初稿 | 确认采用“全部迁入 superpowers”方案 |
