---
id: SPEC-009
type: spec
status: 已定
date: 2026-11-22
related: [R-510, R-509, SPEC-003, SPEC-004, ADR-018]
---

# 自由的媒体模型管理：TTS 与自定义服务

> 基线：`dev`（合并 `feat/design-docs-landing` 后）。
> 关联：R-510、R-509；实现契约见 [SPEC-004](2026-11-20-media-provider-contract-design.zh-CN.md)。

## 1. 现象与证据

- LLM/harness 已有统一的 Model Platform：`apps/desktop/chat/src/components/ModelPlatform.tsx`，可以读写 Claude Code、Codex、DSH 的 provider、模型和密钥。
- 媒体侧后端已经支持与 LLM 同构的扁平 provider：`packages/openfilm/studio/server/providers/media/{catalog,registry,runtime,route}.mjs`，配置存在 `~/.openfilm/providers.json` 的 `providers` 字段，密钥与内置 provider 一样封装。
- 但 Settings → Services 只能看到内置 provider（`providers/index.mjs` 的 `BUILT_IN`）与代码模块形式的 `added` provider；没有新增/编辑/删除扁平 provider 的 API 或界面。
- TTS 的模型选择走 `settings.use/model` 与模型选择器；声音选择走 `library/voices.json` 的静态清单，用户自定义的 TTS 端点没有声音条目，只能手填 voice id。
- 结论：后端能力已经存在，缺的是“用户可管理”的入口和数据校验。

## 2. 目标

1. 在 Settings → Services 里新增、编辑、删除用户自己的媒体服务（OpenAI 兼容、fal 队列、自定义 JSON 网关等），不改源码、不装插件。
2. 每个服务可以自由声明模型：能力（`tts`、`asr`、`image`、`video` 等）、模型 id、显示名。
3. TTS 模型可以声明声音（id、名称、语言、性别），声明后出现在画布/图库的声音选择器里；没有声明时仍可手填 voice id。
4. 新服务立即出现在“每种媒体用什么”的选择器和路由里；密钥只写不回显，沿用现有 `keys[id]` 的封装与 `keyStatus/last4`。
5. 删除服务时，相关密钥、选择和路由一起清理，不留下无法解释的引用。

## 3. 非目标

- 不执行用户提交的代码（不恢复 `provider.mjs` 动态模块作为主路径）。
- 不做 provider 市场、远程目录下载或签名校验。
- 不改变内置 provider 的适配器协议；不承诺任意厂商的私有 API 协议。
- 不替代 `custom` services（agent 用 `openfilm get call` 调用的通用 HTTP 服务）；两者用途不同。
- 不在本轮做“服务健康检查”页面；`refresh`/`probe` 已有的能力保持。

## 4. 方案比较

| 方案 | 做法 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- | --- |
| A. 把 `custom` 服务升级成媒体 provider | 复用地址/密钥/备注 | 已有表单 | 没有能力、模型、路由语义；会让 agent 调用与媒体路由混在一起 | 否 |
| B. 在现有扁平 provider 配置上做 CRUD | 新增 `defined` API + Settings 表单，写 `settings.providers[id]` | 复用已合并的 registry/runtime/route；与 LLM 同构；测试面小 | 需要新的校验与 UI | **采用** |
| C. 用户提交 `provider.mjs` | 动态模块 | 无限扩展 | 代码执行与供应链风险；打包/审计困难 | 否 |

## 5. 设计

### 5.1 数据形状

写入 `~/.openfilm/providers.json` 的 `providers`（与 SPEC-004 §6.2 一致）：

```json
{
  "version": 2,
  "providers": {
    "my-tts": {
      "name": "My TTS",
      "api": "openai-media",
      "baseURL": "https://tts.example.com/v1",
      "apiKeyEnv": "MY_TTS_API_KEY",
      "keysUrl": "https://tts.example.com/keys",
      "models": [
        {
          "id": "voice-v1",
          "name": "Voice v1",
          "capability": "tts",
          "voices": [
            { "id": "alloy", "name": "Alloy", "language": "en-US", "gender": "n" },
            { "id": "zh-female", "name": "中文女声", "language": "zh-CN", "gender": "f" }
          ]
        }
      ]
    }
  },
  "keys": { "my-tts": "<sealed or plain, as the app keeps it>" }
}
```

- `api` 必须是本构建有适配器的协议：`openai-media`、`media-json`、`fal-queue`、`local`。
- `models[].capability` 使用现有 `Capability` 联合类型；本轮 UI 先暴露 `tts`、`asr`、`image`、`video`，其余能力仍可由手写配置进入。
- `voices` 是 `MediaModel` 的扩展字段；`mergeProviders` 保留未知字段，因此不会破坏现有 catalog/适配器。
- 一个服务只对应一个 `baseURL` 和一份 key。需要两个地址时新建两个条目（ADR-018）。

### 5.2 服务端 API

全部挂在 `/api/providers` 下，复用 `providersRoute` 的鉴权（浏览器/受信页面可写，agent 不可写）：

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `POST` | `/defined` | 新增；body `{ name, api, baseURL, apiKeyEnv?, keysUrl?, key?, models[] }` |
| `PUT` | `/defined/:id` | 编辑；`key` 缺省保留，`''` 删除 |
| `DELETE` | `/defined/:id` | 删除并清理 key、`off`、`use`、`routes` 中的引用 |

`GET /api/providers` 的每个扁平 provider 增加只读字段：`defined: true`、`api`、`baseURL`、`rawModels`（含 capability/voices 的原始模型数组）。密钥仍只返回 `source/last4/envKey`。

校验（失败返回 400/404，一句话说明）：

- `name` 1–60 字符；id 由名称生成的小写 slug，或以 `id` 显式给出；不能占用内置 provider 的 id。
- `baseURL` 走 `validateBaseURL`：https，或本机的 http；不得带用户名/密码。
- `api` 必须有适配器。
- `models` 至少一个；每个 `id` 非空且在同一 provider 内唯一；`capability` 必须是已知能力。
- `voices` 可选；每项 `id` 非空且唯一，`name` 可选，`language` 可选，`gender` 为 `m/f/n` 或省略。
- `key` 走现有 `cleanKey`（允许空串表示“无密钥”）；写入后由 `changeSettings` 按现有 sealer 封装。

### 5.3 路由与选择

- `freshProviders()` 已经把 `settings.providers` 转成 runtime provider；新条目自动进入 `OWN`、模型选择器和 `chooseProvider`。
- 新增/编辑后调用 `freshProviders({ force: true })`，确保下一次读取状态即可见。
- 删除时移除 `settings.routes[verb]` 中该 provider 的候选；候选清空则删除该 capability 的 route。`fill` 仍按现有规则给没有选择的 kind 选第一个可用 provider。

### 5.4 声音

- `/api/library/voices` 返回静态库 + 每个 `defined` TTS provider 的 models/voices。
- provider 条目：`{ id, name, models: [{ id, name }] }`，与 `library/voices.json` 的形状一致。
- voice 条目：`{ provider: id, id, name, description, gender, age, language, accent, tags: [], sample: null, featured: true, uses: null }`。
- `voiceAccess` 现有逻辑即可把该服务识别为可直接使用（`via: <id>`）；画布的声音选择器会显示声明过的声音。
- 没有声明声音的 TTS 模型继续用现有 `VoiceId` 手填入口，不伪造 voice。

### 5.5 UI

Settings → Services：

1. ServicesBar 的 “Add a provider” 增加第二行动作 “Add a media service”，打开新表单。
2. 新增/编辑表单字段：名称、协议（api）、地址、环境变量名（可选）、密钥（新增必填可用；编辑留空保留）、模型行（能力、id、显示名、删除）、TTS 模型的声音行（id = 名称，可用逗号或换行分隔）。
3. 用户定义的服务在 chip 区单独成组（“Your services”），连接状态、密钥、模型与内置服务一致展示。
4. 服务卡片增加 “Edit” 与 “Delete”；删除前确认。删除后回到 Services 列表。
5. 所有文案进 i18n：英文为默认，`zh-CN` 提供中文；其它语言回退英文。

### 5.6 失败与恢复

- 保存失败：表单保留输入，显示服务端返回的句子；不关闭表单。
- 密钥无效：沿用现有 `connectionError`/`problem` 展示；编辑其他字段不影响已存密钥。
- 删除失败：保留条目和密钥，显示原因。
- 地址/模型被外部改坏：`freshProviders` 的 `invalidBaseURL`/`unsupported-api` 仍让条目可见并说明原因；编辑表单可以修正。
- 回滚：条目保存在 `providers.json`；删除条目即撤销。没有迁移，也没有写入内置 catalog。

## 6. 测试与验收

- 单元：`defined` 校验（名称、id 冲突、地址、协议、模型/声音去重、密钥保留/清除）。
- 路由：创建后 `GET /api/providers` 可见、`PUT /use` 能选它的模型；删除后路由不再引用；密钥不回显。
- 声音：`/api/library/voices` 合并声明的 voices；无 voices 时不伪造。
- UI：typecheck；至少覆盖表单转换的纯函数（`models` 文本 ↔ 数组、voices 文本 ↔ 数组）。
- 命令：

```sh
node --test packages/openfilm/studio/server/providers/defined.test.mjs
node --test packages/openfilm/studio/server/providers/index.test.mjs packages/openfilm/studio/server/keys-v2.test.mjs
pnpm --filter openfilm typecheck
pnpm --filter @openfilm/desktop typecheck
node scripts/check-docs.mjs
```

- 手工验收：本地起一个 OpenAI 兼容 TTS（或 `media-json` 网关），在 Settings 里新增，选择它的 TTS 模型与声音，生成一条 voice-over；删除后选择器不再出现该服务。
