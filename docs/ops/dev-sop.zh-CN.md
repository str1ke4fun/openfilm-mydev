# 开发 SOP：以 `dev` 为基线

本文是分支、编号、合并与清理的操作手册。硬规则写在根目录 `CLAUDE.md` 第 5 节；这里是可照做的步骤。

## 1. 分支模型

| 分支 | 作用 | 推送 |
| --- | --- | --- |
| `dev` | 唯一集成分支，本地维护 | **不推送** |
| `feat/R-xxx-*` | 新功能 | 可推送自己的 fork |
| `fix/R-xxx-*` | 修复 | 同上 |
| `release/<version>` | 交付 | 按发布流程 |
| `main` / `origin/main` | 上游公开仓库 | 只读 |

`origin` 是上游 `github.com/openfilm/openfilm`，没有 `origin/dev`。`dev` 是本地集成分支，不要推上去。

## 2. 开工

1. 确认基线干净：

   ```powershell
   git -C D:\openfilm\.worktrees\dev status --porcelain
   ```

   只应有被忽略的生成物；有未提交改动先处理，不要在别人的半成品上开新分支。

2. 从 `dev` 开新 worktree 和分支：

   ```powershell
   git -C D:\openfilm worktree add .worktrees/feat/R-xxx-topic -b feat/R-xxx-topic dev
   ```

3. 核对分支真的检出在这个 worktree：

   ```powershell
   git -C D:\openfilm\.worktrees\feat\R-xxx-topic rev-parse --abbrev-ref HEAD
   ```

   输出必须是 `feat/R-xxx-topic`。如果显示 `HEAD`，说明这是 detached 副本：不要在这里提交，先找到真正检出该分支的 worktree（`git worktree list`）。

4. 安装依赖：

   ```powershell
   pnpm -C D:\openfilm\.worktrees\feat\R-xxx-topic install
   ```

   `packages/openfilm/vendor/` 由 `prepare` 中的 `sync-breakdown.mjs` 生成，已被忽略；不要提交它。

5. 先跑基线测试，确认起点是绿的。

## 3. 编号规则

编号是全局的，不按分支分段。

写 spec、research、需求或计划前，先在 `dev` 上查下一个空号：

```powershell
git -C D:\openfilm\.worktrees\dev grep -n 'SPEC-0' -- docs/superpowers/README.zh-CN.md
git -C D:\openfilm\.worktrees\dev grep -n 'RES-0' -- docs/superpowers/README.zh-CN.md
git -C D:\openfilm\.worktrees\dev grep -n 'R-5' -- docs/superpowers/specs/2026-11-20-custom-client-design.zh-CN.md
```

规则：

- `R-xxx` 按 SPEC-000 第 8 节的分段递增，不复用。
- `SPEC-xxx`、`RES-xxx` 各自递增，不复用。
- 两条分支撞号时，**先给尚未合并、或用得较少的一条线换号**，再合并。换号要同时改：frontmatter `id`、`related`、正文交叉引用、README 索引、SPEC-000 的 §8 索引行与小节标题。
- 换号提交单独做，先让 `dev` 自身通过 `pnpm check:docs`，再合并。

## 4. 开发与提交

- 设计文档不直接改代码；代码改动走分支提交或 `patches/`。
- 中文文档用 `*.zh-CN.md`，代码与注释用英文。
- 用户可见的 `openfilm` 变化带 changeset：

  ```powershell
  pnpm changeset
  ```

  或在 `.changeset/` 手写一个 Markdown 文件。
- 不提交 `.dev/`、`.pnpm-store/`、`node_modules/`、`.tmp-esbuild.exe`、`vendor/` 和临时目录。

## 5. 合并检查表

合并回 `dev` 前，在功能分支的 worktree 里依次确认：

| 检查 | 命令 |
| --- | --- |
| 文档链接、ID、索引 | `pnpm check:docs` |
| 改动的测试 | `node --test <改动的测试文件>` |
| 类型 | `pnpm typecheck` |
| 打包相关改动 | `pnpm check:pack` |
| 用户可见变化 | `.changeset/*.md` 已提交 |
| 工作区 | `git status --porcelain` 只剩忽略项 |

然后把最新的 `dev` 合进功能分支，解决冲突并重跑上面的检查：

```powershell
git -C D:\openfilm\.worktrees\feat\R-xxx-topic merge dev
```

合并回 `dev` 用 `--no-ff`，保留一条可追溯的合并提交：

```powershell
git -C D:\openfilm\.worktrees\dev merge --no-ff feat/R-xxx-topic
```

冲突处理约定：

- 文档：取并集；编号以 `dev` 已分配的为准。
- 索引：README 全量索引与 SPEC-000 §8 都要登记两条线的文档。
- 测试：取语义并集。两边改了同一个默认值或同一段预期时，按合并后的真实行为重写断言，并跑该测试确认。
- 解决后删干净 `<<<<<<<` / `=======` / `>>>>>>>`，再跑 `pnpm check:docs`。

出现无法判断的冲突时中止合并，不要强行提交：

```powershell
git -C D:\openfilm\.worktrees\dev merge --abort
```

## 6. 合并后清理

1. 确认功能分支没有未提交改动，再删 worktree 和分支：

   ```powershell
   git -C D:\openfilm\.worktrees\feat\R-xxx-topic status --porcelain
   git -C D:\openfilm worktree remove .worktrees/feat/R-xxx-topic
   git -C D:\openfilm branch -d feat/R-xxx-topic
   git -C D:\openfilm worktree prune
   ```

2. 如果分支被别的 worktree 检出，先在那个 worktree 切走，再删。
3. 不推送 `dev`。

## 7. 常见事故

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 新分支“没带上”某功能 | 分支从旧基线或 detached HEAD 开的 | 从 `dev` 重开；用 `rev-parse --abbrev-ref HEAD` 核对 |
| 分支名在，但当前是 `HEAD` | 同一个提交被另一个 worktree 以 detached 方式检出 | 用 `git worktree list` 找到真正的检出点，在那边工作 |
| 合并时两边编号撞车 | 编号分配时没看 `dev` | 先给一条线整体换号，单独提交，再合并 |
| `pnpm check:docs` 报重复 ID / 索引缺失 | 只改了 frontmatter 或只改了 README | 同步 frontmatter、`related`、README 索引与 SPEC-000 |
| 测试在合并后语义失败 | 两边分别改了同一段预期 | 按合并后的真实行为重写断言，不要二选一 |
| `pnpm install --frozen-lockfile` 报 lock 不一致 | 依赖有增删但 lock 没提交 | 看 `git diff pnpm-lock.yaml`，确认增量后跑普通 `pnpm install` 并提交 lock |
