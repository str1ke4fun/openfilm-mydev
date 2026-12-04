# 计划：SPEC-021 首启模型可见性

规格：[SPEC-021](../specs/2026-12-04-harness-model-visibility-design.zh-CN.md)。分支：`fix/R-523-harness-model-import`。

## 任务

1. **WorkBuddy 条目解析**（`bundled-agents.mjs`）
   - 先写测试：数组形状 → `entries` 一条、`providers: 1`、无 `sk-`；对象形状不变；`readWorkBuddyModel` 返回地址/模型/key 且仅供主进程。
   - 再把 `modelProviderCount` 换成 `readWorkBuddyModels`，`findWorkBuddy().models` 增加 `entries`。
2. **WorkBuddy 目的地**（`harness-discovery.mjs`、`setup-flow.mjs`）
   - 先写测试：有条目时目的地 `['workbuddy-builtin','openfilm-byok']`；无条目只有 BYOK；默认目的地优先内置。
   - 再实现 `destinationsOf('workbuddy', models)` 与 `defaultDestination`。
3. **WorkBuddy 写入**（`provider-apply.mjs`）
   - 先写测试：`workbuddy-builtin` 不要求请求 key；读条目、写 roster；`model-gone`/`key-missing`。
   - 再实现路由；`APPLY_DESTINATIONS` 增加该项。
4. **DSH 扫描**（`model-platform.mjs`、`harness-discovery.mjs`、`main.mjs`）
   - 先写测试：公开 `dshProfiles()` 无 `last4`；扫描 `config.profiles` 覆盖两个 profile 且无 `last4`。
   - 再实现公开方法与 `createDiscovery({ dshProfiles })` 注入。
5. **DSH 合并导入**（`model-platform.mjs`、IPC、bridge、ModelPlatform）
   - 先写测试：合并两套 provider、按 id 去重、保留 `apiKeyEnv`、默认模型不变、`active.deepseek = 'acp'`。
   - 再实现 `importDshProviders`、`desktop:models:import-dsh`、页面按钮与计数。
6. **向导 UI**（`SetupWizard.tsx`、`HarnessPicker.tsx`、`ProviderDestination.tsx`、`setup-wizard.ts`、i18n）
   - WorkBuddy 内置条目单选 + API 选择；DSH 行计数；`draftErrors` 在不需要 key 的目的地跳过 key。
7. **首启使用 DSH 已配模型**（第二轮：`setup-wizard.ts`、`SetupWizard.tsx`、`provider-apply.mjs`、i18n）
   - 先写测试：`dsh-existing` 只调 `switchDshProvider(profileId, providerId, model)`；缺参 `invalid-provider`；非 DSH `unsupported`。
   - 再实现 `dshChoices`/`firstDshPick` 与向导 `source` 步骤（使用已配模型 / 配新模型），目的地与结果页的返回/重试改道。
   - 聊天菜单：`ensureDshOverlay()` 在还没有 overlay 时自动导入全部 profile（已有 overlay 不覆盖），`launchHarness` 在 DSH 启动前 await 它；用真实的 DSH ACP 会话验证模型列表包含 desktop 的 grok。
   - 入口：`ModelPlatformHost` 移到聊天根节点（会话中也能打开），模型菜单底部加「模型服务」一行。
8. **验证**
   - `node --test apps/desktop/src/{bundled-agents,harness-discovery,provider-apply,setup-flow,model-platform}.test.mjs`
   - `pnpm typecheck`
   - `pnpm check:docs`
   - 在 `fix/R-523-harness-model-import` 提交；不合并到 `dev`，等待人工检查。
