---
related: [SPEC-020, R-522, SPEC-001, SPEC-002, SPEC-006]
---

# 实施计划：harness 自动连接与首启向导（R-522 / SPEC-020）

- **Spec**：[SPEC-020](../specs/2026-12-03-harness-autolink-design.zh-CN.md)
- **分支**：`feat/R-522-harness-autolink`，worktree `.worktrees/feat/R-522-harness-autolink`，从本地 `dev` 切出
- **目标**：两个入口（桌面首启向导、分支启动器）共用一次只读扫描；用户只填 baseURL + key，由 OpenFilm 写进选中的目标并测试
- **非目标**：不写 WorkBuddy 的 `models.json`；不把 WorkBuddy / Qoder 注册成 ACP agent；不猜任何 harness 的配置格式

## Spike（时间盒）

- [x] **S1 WorkBuddy ACP** —— 未通过：自带 CLI 需要 WorkBuddy 应用内存里的网关凭据，无法独立 `initialize → session/new → prompt`。结论：WorkBuddy 只做检测 + BYOK。
- [x] **S2 Qoder ACP** —— 未通过：本机未安装，`qodercli --acp` 无法验证。结论：检测 + 安装页 + BYOK，`acp.verified = false`。
- [x] **S3 DSH overlay add-provider** —— 通过：在副本 overlay 上读 → 合并 → 带 `sourceHash` 写 → probe；其他 provider 与默认模型保持不变；冲突零写入。结论：按此实现 `addProvider` / `removeProvider`。

## 任务

- [x] **T0 分支与基线**：`feat/R-522-harness-autolink` + worktree；核对 R-522 / SPEC-020 未被占用（R-517…R-521、SPEC-016…SPEC-019 在未合入的 `feat/R-511-rea-capability-transfer` 上，故从 522 / 020 起用）。
- [x] **T1 `setup-flow.mjs`**：`STEP_ORDER`、`nextStep`、`defaultDestination`、`validateDraft`、`shouldAutoOpen`、`DISMISS_DAYS`；测试先写。
- [x] **T2 `bundled-agents.mjs`**：WorkBuddy 应用 / 自带 CLI / 自带 Node 的定位与 `models.json` 的“只报存在性”；Qoder 命令名与安装页。`workbuddy-config.mjs` 随 S1 取消。
- [x] **T3 `harness-discovery.mjs` + `apps/desktop/scripts/harness-scan.mjs`**：`SCAN_VERSION = 1`、`HARNESS_IDS`、注入式依赖、`--json/--pretty/--deep/--timeout`；空 home 全 absent 且退出 0；报告不含 key。
- [x] **T4 写入路由**：`harness-ipc.mjs` 的 `addProvider` / `removeProvider`（合并、`sourceHash` 冲突、备份、sealed key、probe、删最后一个时删 overlay）；`provider-apply.mjs` 三条目的地与统一校验/脱敏。
- [x] **T5 IPC 与接线**：`desktop:setup:scan|start|configure|complete|dismiss-wizard|open`；`main.mjs` 注入 discovery / apply / startHarness 与 `setupRequest(process.argv, process.env)`；`openfilm://setup[/<id>]`；preload / shell bridge / app bridge / `desktop-bridge.ts`。
- [x] **T6 向导 UI**：`components/setup/*`、`lib/setup-wizard.ts`、`state/setup-wizard.ts`、`ProviderRow.tsx`、`App.tsx` 挂载与自动打开、`ReadinessPanel` 再次进入按钮、en-US / zh-CN 文案。
- [x] **T7 启动器**：仓库外的 `D:\openfilm-launcher\branch_launcher.py` 增加“AI 环境”面板（后台扫描、20 秒超时、失败只改标签、详情窗口、`OPENFILM_SETUP` 启动桌面）与 `--scan`（UTF-8 JSON）。README 同步。
- [x] **T8 文档与门禁**：SPEC-020、R-522 登记（SPEC-000 §8 + 索引）、本计划、changeset；跑门禁。

## 追加（首启实测反馈）

- [x] **T9 模型列表**：`model-list.mjs` + `model-list.test.mjs`（OpenAI `GET {base}/models`、Anthropic `GET {base}/v1/models`；15 秒超时、2 MB / 500 条上限、去重、`invalid-provider|key-refused|web-page|unreachable|answered` 错误码、`redact`）；`setup-ipc.mjs` 增加 `modelList` 注入与 `desktop:setup:models`；`main.mjs`、`preload.cjs`、`desktop-bridge.ts` 接线；向导“获取模型列表”按钮 + `datalist` 自动填入。
- [x] **T10 读图能力**：`validateDraft` 可选 `images`（布尔）；`provider-apply.mjs` 在 overlay 目标把 `images` 写成模型 `input`（`['text','image']` / `['text']`，缺省保持旧形状）；向导对 DSH overlay 显示默认勾选的“该模型支持读图”，BYOK 目标提示保存时用图片探测；en-US / zh-CN 文案。

## 验证命令

```powershell
node --test apps/desktop/src/setup-flow.test.mjs apps/desktop/src/bundled-agents.test.mjs apps/desktop/src/harness-discovery.test.mjs apps/desktop/src/provider-apply.test.mjs apps/desktop/src/harness-ipc.test.mjs apps/desktop/src/setup-ipc.test.mjs apps/desktop/src/setup-status.test.mjs apps/desktop/src/deep-links.test.mjs apps/desktop/scripts/harness-scan.test.mjs apps/desktop/src/model-list.test.mjs
node apps/desktop/scripts/harness-scan.mjs --json --pretty --deep
pnpm typecheck
pnpm check:docs
pnpm check:pack
```

本机端到端（人工）：

1. 空安装 → 向导自动打开；`OPENFILM_SETUP=claude pnpm dev:desktop` → 打开并预选。
2. DSH 缺 provider：目标只有 OpenFilm overlay / BYOK；填地址、模型、假 key → 保存 → 备份存在 → key 只在 sealed 存储 → probe 结果可见。
3. 错误路径：错误 key（保留 provider + Retry/Remove）、外部改动 overlay 后保存（冲突、不覆盖）、`http://` 非 loopback（拒绝）、model 为空（拒绝）。
4. WorkBuddy：只出现 BYOK；不写 `~/.workbuddy`；Qoder：未安装只给安装链接。
5. 启动器：`python branch_launcher.py --scan` 退出 0；面板扫描不阻塞；“在桌面版中配置…”打开预选的向导。

## 备注

- ACP 核对（只读检查本机 DSH NEXT 的 ACP 桥）：`initialize` 用默认 provider/model 的 `input` 解析 `inputModalities`，据此声明 `promptCapabilities.image`；OpenFilm 只在它为真时发送图片块。`session/new` 的 `configOptions`（`category: 'model'`，按 provider 分组）就是运行时模型列表，OpenFilm 已消费。ACP 没有逐模型能力字段；会话中切到文本模型后的带图请求由 DSH 在 `session/prompt` 拒绝。
- 启动器文件在仓库外（`D:\openfilm-launcher\`），改动不进入本分支提交；打包后的 exe 需要重新运行 `build.ps1`。
- `provider-apply.mjs` 从 `harness-ipc.mjs` 取 `validBaseURL`（后者 re-export `base-url.mjs`）；chat 包只引 `base-url.mjs` / `setup-flow.mjs`，避免把 `node:crypto` 带进浏览器构建。
