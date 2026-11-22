# 定制补丁队列

这里的每个文件都是一个可独立 `git apply` 的 unified diff，基于明确的上游 commit。

## 命名

`NNNN-<short-name>.patch`，按应用顺序编号。一个补丁只做一件事，不混入格式化或无关改动。

## 生成要求

- 基线 commit 写在下面的表里，也写在补丁说明中。
- 新增文件要进补丁：`git add -N <file>` 后再 `git diff`，最后 `git reset -- <file>`。
- 生成后必须在干净 worktree 上验证：
  ```sh
  git worktree add /tmp/check <base> --detach
  git -C /tmp/check apply --check /path/to/patch
  git -C /tmp/check apply /path/to/patch
  ```
- 应用后对应测试必须通过。

## 当前补丁

| 补丁 | 基线 | 内容 | SHA-256 |
| --- | --- | --- | --- |
| `0001-dsh-next-agent.patch` | `715c3a6` | 识别 DSH NEXT，生成 `dsh.cmd` shim，检测与手动选择回退 | `0c7ee18b11b95889d82984c79eb4b44889dd97a66736ea3b56d7bf15af9ee0c6` |

## 应用

```sh
git checkout 715c3a6
git apply --check patches/0001-dsh-next-agent.patch
git apply patches/0001-dsh-next-agent.patch
node --test apps/desktop/src/agent-installation.test.mjs
```

如果当前工作区已经包含这些改动（`git status` 能看到修改），不要重复应用。

期望结果：45 个测试通过。

## 回滚

```sh
git apply -R patches/0001-dsh-next-agent.patch
```

或者直接丢弃工作区改动（确认没有别的未提交内容后）：

```sh
git checkout -- apps/desktop/src/agent-installation.mjs apps/desktop/src/agent-installation.test.mjs
rm .changeset/dsh-next-agent.md docs/dsh-next.zh-CN.md
```