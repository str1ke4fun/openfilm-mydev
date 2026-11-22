---
id: PLAN-2026-11-22-free-media-models
type: plan
status: 已完成
date: 2026-11-22
related: [SPEC-009, R-510]
---

# 实现计划：自由的媒体模型管理（TTS 优先）

Spec：[SPEC-009](../specs/2026-11-22-free-media-models-design.zh-CN.md)

## 任务

1. [x] 服务端校验与 CRUD 纯函数：`packages/openfilm/studio/server/providers/defined.mjs`
   - `definedFrom`（把页面输入变成扁平 provider 定义）
   - `removeDefined`（删除时的 key/off/use/routes 清理）
   - `withDefinedVoices`（把定义的 TTS voices 合进 `/api/library/voices`）
   - 先写 `defined.test.mjs` 的失败用例。
2. [x] `providersRoute` 增加 `POST/PUT/DELETE /api/providers/defined[/:id]`；状态里给扁平 provider 加 `defined/api/baseURL/rawModels`。
3. [x] `/api/library/voices` 合并用户定义的声音。
4. [x] Studio UI 类型与 hook：`OwnProvider` 增加 `defined/api/baseURL/rawModels`；`saveDefined/removeDefined`。
5. [x] Settings UI：新增/编辑对话框、卡片上的 Edit/Delete、TTS 声音行；i18n 英文 + 简中。
6. [x] 模型选择器/声音选择器验证：新服务出现在“每种媒体用什么”，声音出现在 VoicePicker。
7. [x] 验证：目标测试、typecheck、`node scripts/check-docs.mjs`；更新本计划勾选与 Spec 状态。

## 验证命令

```sh
node --test packages/openfilm/studio/server/providers/defined.test.mjs
node --test packages/openfilm/studio/server/providers/index.test.mjs packages/openfilm/studio/server/keys-v2.test.mjs
pnpm --filter openfilm typecheck
pnpm --filter @openfilm/desktop typecheck
node scripts/check-docs.mjs
```

## 分支

`feat/R-510-free-media-models`，从 `dev` 起。
