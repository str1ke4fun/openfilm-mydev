---
id: SPEC-006
type: spec
status: 待审
implementation: 部分实现（可执行项已落地；批量 compose 无入口，未做）
date: 2026-11-20
related: [R-504, R-501, R-507, R-508]
---

# 非专业用户引导：嵌入状态、模型选择与剪辑风险

> **实现进展（2026-12-04 回填）**：部分实现。首启向导、聊天空状态的下一步、ReadinessPanel、就地错误恢复与破坏性操作确认已由 [SPEC-020](2026-12-03-harness-autolink-design.zh-CN.md)、[SPEC-021](2026-12-04-harness-model-visibility-design.zh-CN.md) 及既有 Studio 组件覆盖。未做：首次导入/删原声/批量 compose/导出时的剪辑风险检查清单，“能力 + 成本 + 隐私”的模型选择卡，统一的“环境准备”入口，以及完成后回来修改的单一入口。
>
> **实现进展（2026-12-05 落地）**：本页的可执行项已随 `feat/design-docs-closure` 分支实现并验证：剪辑风险清单（首次导入、首次删原声、首次导出各问一次，`packages/openfilm/studio/ui/src/lib/risk-checks.ts` 与 `components/RiskNotice.tsx`，门设在 `MediaPool` 导入、`ProjectView` 删原声与导出、`openfilm.risk.seen` 记忆）；模型选择卡（`lib/model-cards.ts` 从目录的 `io/limits/features/cost/privacy` 读出能力/成本/隐私徽章，Settings → Services 的模型菜单显示，字段经 `studio/server/providers/media/runtime.mjs` 透传、不夹带密钥）；统一的环境准备入口（`apps/desktop/src/setup-status.mjs` 每个状态新增 `nextKeys`，聊天新增 `EnvironmentPanel` 面板，ReadinessPanel 与向导结果各有一个入口回到同一面板）。未做且不虚构：批量 compose 的风险清单——当前代码没有批量 compose 入口；AI 披露项只在调用方明确传入时显示。
>
> 口径说明：提交说明里的「SPEC-006 closed」只指本页可执行项（风险清单、模型选择卡、环境准备入口）已闭环，不代表整页设计全部实现；批量 compose 风险清单仍是未做项，见上一条。
>
> 状态：设计草案 v0.2（待审）  
> 关联：R-504、R-501、R-507、R-508  
> 日期：2026-11-20  
> 对象：第一次用 OpenFilm、不知道什么是 harness/provider/模型、也不会判断剪辑风险的用户。

## 0. 结论

1. **不做显式教程，不做多步向导。** 用户不会为了用软件先读五页说明；长教程会被跳过。
2. 引导嵌入在用户真正要做决定的地方：聊天空状态、Agent 行、Provider 卡、模型选择、导入、删除原声、导出。
3. 核心不是“解释概念”，而是**让状态可见、让下一步可点、让证据可找**。
4. Provider 打通是最容易让人放弃的地方：不能只有“连接成功/失败”，至少要有 `provider-missing / key-missing / model-invalid / testing / ready / failed`，每个失败给原因、证据位置、下一步。
5. 对非专业用户，默认值和“不要做什么”比功能列表更重要。所有破坏性操作要有确认门，所有付费调用要提前说明。
6. 模型选择用“能力 + 成本 + 隐私”卡片，而不是让用户理解 `openai-responses` / `anthropic-messages`。
7. 剪辑风险写成**检查清单**，在首次导入、首次删除原声、首次批量 compose、首次导出时出现。
8. 一个 harness 失败不影响另一个；用户可以“稍后再说”，继续导入/手动剪辑。

## 1. 现状与缺口

### 1.1 已有的

| 组件 | 作用 | 限制 |
| --- | --- | --- |
| `packages/openfilm/studio/ui/src/components/WorkbenchGuide.tsx` | 每个工作台首次打开时的快捷键/说明；`localStorage` 键 `openfilm.guide.seen` | 只讲工作台操作，不讲环境/模型/风险 |
| `packages/openfilm/studio/ui/src/components/settings/AgentConnectionHelp.tsx` | Agent 未安装/未登录/诊断/复制报告 | 用户要先知道去 Settings → Agents |
| `packages/openfilm/studio/ui/src/components/settings/DiagnosticsGroup.tsx` | 诊断信息 | 面向排障，不是首次引导 |
| `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx` | `general / agents / models / developer / shortcuts / advanced` | 没有“环境准备”入口 |
| `packages/openfilm/studio/ui/src/components/settings/ProvidersSection.tsx` / `ModelsSection.tsx` | 媒体服务/模型选择 | 概念多，非专业用户容易迷路 |
| `packages/openfilm/studio/ui/src/components/settings/AgentsSection.tsx` | Agent 列表、安装、连接 | 需要用户理解“Agent”是什么 |

### 1.2 缺的

- 聊天空状态没有“下一步”，用户不知道要先连 Agent。
- Agent/provider 只有“能用/不能用”，没有“卡在哪、去哪找”。
- 没有“我该选哪个模型/服务”的建议。
- 没有“这次剪辑可能损失什么”的清单。
- 没有把“环境检查失败”翻译成用户能执行的下一步。
- 没有多 harness 的总览：用户不知道另一个 Agent 其实已经可用。
- 没有“完成后如何回来改”的入口。

## 2. 设计原则

1. **状态优先，教程最后**：先让用户看到“现在是什么状态、下一步是什么”，不要先上课。
2. **就地引导**：解释放在控件旁边、空状态里、错误展开里；不跳到一个独立教程页。
3. **每个失败都有下一步**：`原因 + 证据位置 + 可点操作`；不允许只有“失败”。
4. **先安全，再强大**：默认不覆盖原素材、不删除原声、不自动发布。
5. **渐进披露**：第一屏只讲“现在要做什么”，Provider/模型参数放到“高级”。
6. **可逆**：每个破坏性操作都有备份/历史/撤销；设置里的选择也能改。
7. **说人话**：用“模型服务”“视频素材”而不是“provider/baseURL/ACP”。
8. **可跳过**：导入、手动剪辑不依赖 Agent；只是聊天/自动剪辑需要。
9. **不重复造轮子**：复用 `AgentConnectionHelp`、`DiagnosticsGroup`、Settings 的现有组件。

## 3. 首次运行：状态面板，不是教程

不做 5 步向导。首次运行只展示一个“准备状态”列表：能自动就自动，不能自动就给下一步。

### 3.1 引导点

| 位置 | 用户的问题 | 设计 |
| --- | --- | --- |
| 聊天空状态 | 为什么不能发消息？ | Agent 列表 + 连接按钮 + “稍后” |
| Agent 行 | 这个 harness 卡在哪？ | 状态 chip + 主操作 + 展开诊断 |
| Provider 卡 | 为什么模型不能用？ | 服务/地址/密钥来源/测试/打开文件夹 |
| 模型选择 | 我该选哪个？ | 能力/成本/隐私卡片 + 推荐 |
| 导入 | 这些素材是什么？ | role 标签 + 参考片默认排除 |
| 删除原声 | 会失去什么？ | 风险提示 + 保留/替换/试听 |
| 导出 | 会不会违规/覆盖？ | 检查清单 + 文件名/声明 |
| 完成 | 以后怎么改？ | 设置 → Agents / 环境检查 |

### 3.2 状态契约

每个失败状态都渲染四段，缺一不可：

```text
what:    现在是什么状态（不是“失败”）
why:     为什么（可展开的技术原因）
next:    至少一个可点操作（重试/输入/登录/换一个/稍后）
where:   证据在哪里（配置路径、打开文件夹、复制诊断）
```

示例：

| 状态 | what | why | next | where |
| --- | --- | --- | --- | --- |
| `absent` | 没找到这个 Agent | 程序不在 PATH/安装目录 | 安装/手动选择/换一个 | 官方页面 |
| `cli-broken` | 找到了，但启动失败 | 版本命令的 stderr | 重装/修复/手动选择 | 路径 + 复制诊断 |
| `needs-login` | 已安装，未登录 | harness 的登录状态 | 登录/切换账号 | harness 自己的入口 |
| `provider-missing` | 没有模型服务 | provider 列表为空 | 应用内置 provider/添加 | 配置文件 + 打开文件夹 |
| `key-missing` | 有服务，缺密钥 | `apiKeyEnv` 不在环境/凭据 | 输入密钥/使用 harness 登录 | 密钥来源说明 |
| `model-invalid` | 默认模型不存在 | provider/model 不匹配 | 选模型/修复默认 | 当前默认模型 |
| `failed` | 测试/启动失败 | HTTP/协议/超时 | 重试/换 provider/复制诊断 | 请求摘要（不含 key） |

### 3.3 状态持久化

建议 `%APPDATA%\OpenFilm\readiness.json`（不要塞进 `agents.json`，也不要叫 onboarding）：

```json
{
  "version": 1,
  "lastCheckedAt": "2026-11-20T12:00:00Z",
  "defaultAgent": "deepseek",
  "dismissed": ["agent-connect"],
  "checks": {
    "environment": "warn",
    "deepseek": "ready",
    "claude": "needs-login"
  }
}
```

规则：

- 不要求用户“完成向导”；只记录最近一次检查和已读提示。
- 用户点“稍后”记 `dismissed`，下次启动只在聊天入口显示一条提示，不重复弹窗。
- `defaultAgent` 持久化；多个 ready 时任选。
- 检查结果可过期；打开设置/聊天时重新探测，不依赖旧缓存。
## 4. 模型选择指南

### 4.1 三种来源

| 来源 | 是什么 | 适合谁 | 注意 |
| --- | --- | --- | --- |
| OpenFilm 内置/账号 | 通过 OpenFilm 服务使用模型 | 不想管 key 的人 | 可能收费；隐私看服务条款 |
| 自己的 key（BYOK） | 用户填 OpenAI/Anthropic/兼容网关的 key | 公司/开发者/想控成本的人 | key 由用户保管；按量计费 |
| Harness 自带 | DSH/Claude/Codex 自己的账号/模型 | 已经装了 harness 的人 | 需要在 harness 里登录/配置 |
| 本地模型 | 本机跑的小模型 | 离线/隐私敏感 | 能力/速度有限，配置复杂 |

### 4.2 选择卡片（不是参数表）

```text
┌─ 推荐：公司肥鱼（DeepSeek V4.1 Flash）──────────────┐
│ 适合：日常剪辑、中文对话、长素材                        │
│ 能力：文字 ✓  图片 ✓  音频 ✗  工具 ✓                   │
│ 成本：按量计费（由公司网关结算）                        │
│ 隐私：素材会发送到公司网关                              │
│ [使用这个]  [测试连接]                                  │
└──────────────────────────────────────────────────────┘
```

能力徽章至少：

- 文字 / 图片 / 音频 / 工具调用 / 长上下文。
- 对剪辑最关键的是：**能不能看图**（分镜/联系表）、**能不能听音频**（ASR 摘要）、**上下文够不够长**（长片）。
- 这些徽章来自 `media-providers.zh-CN.md` 的 `MediaModel.io/limits/cost/privacy`，不是 UI 手写；路由不满足时先解释差在哪，不把模型列进候选。

### 4.3 默认策略

- 首次运行只展示 2–3 个推荐，不展示全部 provider。
- 如果检测到公司网关/DSH provider，把它放第一。
- 如果用户没有模型，允许“先用手动剪辑”，不阻塞导入。
- 选择后显示“这会怎么花钱”：按量/订阅/免费；不确定就写“由服务商计费”。

### 4.4 模型与任务匹配

| 任务 | 最低能力 | 建议 |
| --- | --- | --- |
| 聊天/改字幕 | 文字 | 任意可用模型 |
| 看分镜/选片 | 图片 | 选支持视觉的模型 |
| 听口播/音乐 | 音频或 ASR | 模型不支持音频时，用本地 ASR 摘要 |
| 长片混剪 | 长上下文 + 工具 | 1M ctx 更稳；否则分段 |
| 批量转码/渲染 | 不需要模型 | 本地 ffmpeg |

## 5. 剪辑风险清单

首次导入、首次删除原声、首次批量 compose、首次导出时展示；可在设置里关闭“重复提示”，但发布前仍检查。

| 风险 | 会发生什么 | 预防 | 用户要做什么 |
| --- | --- | --- | --- |
| 覆盖原素材 | 原始文件被改写，无法恢复 | 默认只读；写入新文件；历史/备份 | 确认“另存为” |
| 删除原声 | 采访/环境声/音乐丢失 | 源音轨盘点；`look` 警告；确认门 | 选择保留/替换/混音 |
| 删除片段 | 时间线内容丢失 | 撤销/历史；删除前 diff | 确认删除范围 |
| 付费调用 | 生成语音/图片/视频/模型 token 产生费用 | 首次付费前显示价格/上限；预算提醒 | 确认或换免费方案 |
| 上传隐私素材 | 素材发送到云端 | 明确标注哪些服务会上传；本地选项 | 选择本地/脱敏 |
| 版权/参考片 | 参考片段、示例录像被当成正片发布 | role=reference 默认排除；发布检查 | 确认授权/替换 |
| AI 生成声明 | 删除法定标识或漏标 | 识别声明；保留/迁移；导出记录 | 选择处理方式 |
| 导出覆盖 | 同名文件被覆盖 | 默认加时间戳；覆盖前确认 | 选择新文件名 |
| 长任务中断 | 渲染/分析中断，项目处于半改状态 | 事务/检查点；失败标“未验证” | 重试/回滚 |
| Agent 权限过大 | 删除文件/执行命令 | 权限最小化；危险工具确认 | 审查权限 |

### 5.1 风险提示的文案骨架

```text
这次操作会删除原声

源视频里有 1 条音轨（73 秒）。删除后：
- 采访声/环境声/现场音乐将不再出现在成片；
- 原始文件不会被修改，但时间线无法直接恢复。

[保留原声]  [替换为 BGM]  [先试听]  [取消]
```

```text
检测到 AI 生成声明

00:12.4–00:15.8：“本音频由AI生成”

这可能需要在发布时保留。你可以：
[保留在片头] [移到片尾/说明] [替换为有授权的配音] [删除并记录理由]
```

## 6. UI 骨架

### 6.1 组件

| 组件 | 职责 |
| --- | --- |
| `ReadinessPanel.tsx` | 首次运行/聊天空状态的“准备状态”列表；不是向导 |
| `AgentStatusRow.tsx` | 一个 harness 的状态、主操作、展开诊断 |
| `ProviderStatusCard.tsx` | provider 的状态、密钥来源、测试、打开文件夹 |
| `InlineRecovery.tsx` | 统一的 `what/why/next/where` 错误块 |
| `ModelPicker.tsx` | 推荐卡片、能力徽章、成本/隐私、测试连接 |
| `RiskNotice.tsx` | 风险提示 + 确认门 |
| `MaterialRoles.tsx` | 导入后的 role 分类/批量修改 |
| `ReadinessBanner.tsx` | 聊天入口/工作台顶部的轻提示 |

### 6.2 入口

- 首次启动：在聊天区域显示 `ReadinessPanel`，可直接连接/跳过；不弹多步向导。
- 聊天空状态：显示 `AgentStatusRow` 列表 + “连接”主按钮。
- 设置：`Settings → Agents` 每个 harness 行；`Settings → 诊断` 看完整报告。
- Provider：Agent 行内的 `Providers` 或 `ProviderStatusCard` 的就地展开。
- 导入：`MaterialRoles` + 参考片排除提示。
- 删除原声/批量 compose/导出：`RiskNotice` + 检查清单。

### 6.3 与现有组件的关系

- `AgentConnectionHelp` 的详细诊断保留，但默认折叠在 Agent 行里；不要一上来就展示 stderr。
- `DiagnosticsGroup` 的数据复用，但用“状态 + 一句话 + 下一步”呈现。
- `ModelsSection` 的 provider 卡片复用，但只展示推荐的 2–3 个；高级参数折叠。
- `WorkbenchGuide` 继续负责快捷键/工作台操作；不承担环境/模型/风险。
- 完成后仍然可以在 Settings 里改；没有“向导完成”这个一次性状态。
## 7. 文案与 i18n

新增 key 建议（`packages/openfilm/studio/ui/src/i18n/en.ts` / `zh-CN.ts`）：

```text
readiness.title
readiness.status.ok / warn / fail
readiness.agent.notFound
readiness.agent.install
readiness.agent.login
readiness.agent.retry
readiness.agent.useAnother
readiness.agent.setDefault
readiness.provider.missing
readiness.provider.keyMissing
readiness.provider.modelInvalid
readiness.provider.testing
readiness.provider.ready
readiness.provider.failed
readiness.recovery.what
readiness.recovery.why
readiness.recovery.next
readiness.recovery.where
readiness.recovery.openFolder
readiness.recovery.copyReport
readiness.recovery.useBuiltin
model.recommended
model.capability.image / audio / tools / context
model.cost
model.privacy
risk.title
risk.audio
risk.overwrite
risk.paid
risk.reference
risk.aiDisclosure
risk.confirm
```

要求：

- 中文文案不用“provider/baseURL/ACP”这类词；必要时用括号解释。
- 英文文案保持同样结构，避免以后翻译时缺 key。
- 所有 `{name}` / `{count}` 占位符走现有 i18n 占位符测试。

## 8. 验收

- [ ] 干净用户首次启动：没有必须逐页阅读的多步向导；聊天区域直接显示“准备状态”列表。
- [ ] 没有 harness：不阻塞导入/手动剪辑；聊天入口显示“连接 Agent”，有安装/稍后。
- [ ] 同时装 DSH + Claude Code：两行独立状态；一个失败不影响另一个。
- [ ] 内置 provider 命中且 key 已存在：不需要打开 provider 表单，首次运行直接 `ready`。
- [ ] 内置 provider 命中但 key 缺失：只出现一次就地输入；取消后可稍后再来。
- [ ] Provider 失败：显示 `what/why/next/where`；`打开文件夹`、`复制诊断`、`重试` 至少有一个可用。
- [ ] 模型卡片能显示图片/音频/工具能力；不支持的模型在“看分镜/听音频”任务上给提示。
- [ ] 首次删除原声：出现风险提示；选择“保留”后时间线不变。
- [ ] 首次使用 reference 素材：被拦截；用户能一键改为“正片”。
- [ ] 首次遇到 AI 声明：出现四种处理选项；删除时记录理由。
- [ ] 重启后不重复弹提示；设置里能重新检查；`defaultAgent` 保持。
- [ ] 中文/英文文案 key 完整，占位符测试通过。

## 9. 开放问题

1. `ReadinessPanel` 放在 Studio UI 还是 Electron shell？Studio 有现成 Settings 组件，但首启时 Studio 可能还没加载完；需要启动时序设计。
2. 内置 provider 能自动到哪一步？没有 key 时必须打断，还是可以先进入“只读/手动剪辑”模式？
3. Provider 状态机放在 `harness-providers` 还是独立的 `readiness` 模块？两边必须共用同一套状态码。
4. 模型推荐列表从哪来？OpenFilm 服务、DSH profile、用户 BYOK 的合并排序规则。
5. 风险提示的频率：每次都提示会烦；按“首次/高风险/发布前”分层。
6. 是否提供“演示项目”让用户先安全地试一遍？不做教程，但可以给一个可撤销的示例项目。
7. 多 harness 的默认路由：全局、工作区、每会话？UI 上如何让用户知道“现在这条消息会用谁”？
8. 如何衡量“用户放弃”？需要埋点看 provider 失败后的退出/重试，而不是只看安装成功率。
6. 非专业用户的“撤销”能力到什么程度？时间线撤销、文件历史、整项目快照的成本。