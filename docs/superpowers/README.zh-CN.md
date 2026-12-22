# Superpowers 文档总索引

> 唯一入口。`README.md` 是三行英文指针，指向本文件。
> 基线：OpenFilm 0.4.0，commit `715c3a6`。
> 原则：文档只增不删；被推翻的结论保留，并在 ADR 里写原因。

这份索引把“已经定下来的交付规则”和“还在评审/调研的设计”分开。实现前先看**状态**，不要把草案当成已承诺的需求。

## 状态图例

| 状态 | 含义 |
| --- | --- |
| 草案 | 方向已写，细节仍会改 |
| 待审 | 等待评审或用户确认 |
| 已定 | 已确认，可以据此实现 |
| 调研中 | 只回答“是什么/为什么”，不锁定实现 |
| 已推翻 | 结论不再采用；`related` 指向替代文档 |
| 参考 | 路线图、示例、模板等非承诺性材料 |

实现进度另记在文档 frontmatter 的 `implementation` 与正文「实现进展」块；索引状态列可写作 `草案 · 部分实现`。取值：`未实现` / `部分实现` / `已实现（未合并）` / `已实现`。

## 全自动剪片从这里开始

先读 [SPEC-030 全自动剪片指导性设计](specs/2026-12-16-autonomous-editing-design.zh-CN.md)。它用一次访谈改剪说明 OpenFilm、第三方 Harness 和 Agent 如何分工，哪些能力先做，以及如何验证剪辑经验。

工程评审和实现参考 [SPEC-031 全自动剪片详细设计](specs/2026-12-16-autonomous-editing-detailed-design.zh-CN.md)。§1 提供可复现的时间线样例，§3～9 说明任务、接口、提交与预览边界，§10 给出端到端验收、盲评口径和安全停止矩阵。观察字段以 SPEC-031 §4 为准。

实现后契约闭环与安全修正见 [SPEC-032](specs/2026-12-18-agent-autoedit-contract-hardening-design.zh-CN.md)，包括宿主协议、CLI/JSON 契约、写入保真、计划过期检查、材料检索和预览能力验收。实施任务见[计划](plans/2026-12-18-agent-autoedit-contract-hardening.zh-CN.md)。

**当前基线（2026-12-22）：** 文档与实现统一以本地 `dev` 为准；覆盖率评估应在包含最新合并的 `dev` 或其同步工作树上进行，不使用停在历史提交 `20e7b81` 的游离检出。

## 全量索引

路径相对本文件（`docs/superpowers/`）。

| ID | 文档 | 类型 | 状态 | 关联需求 / 文档 |
| --- | --- | --- | --- | --- |
| SPEC-000 | [SPEC-000 定制客户端总设计](specs/2026-11-20-custom-client-design.zh-CN.md) | spec | 草案 | R-001…R-525、R-531～R-535 |
| SPEC-001 | [SPEC-001 安装与首次运行](specs/2026-11-20-install-flow-design.zh-CN.md) | spec | 待审 · 已实现（核心） | R-501、R-403、R-506、R-507、R-508 |
| SPEC-002 | [SPEC-002 Harness Provider](specs/2026-11-20-harness-providers-design.zh-CN.md) | spec | 待审 · 部分实现（多 harness provider 表单未做） | R-502、R-506、R-507、R-508 |
| SPEC-003 | [SPEC-003 媒体 Provider 总览](specs/2026-11-20-media-providers-design.zh-CN.md) | spec | 待审 · 已实现（P0–P2；diarization/签名未做） | [SPEC-004](specs/2026-11-20-media-provider-contract-design.zh-CN.md)、R-509、R-503、R-504、R-505、R-507、R-508 |
| SPEC-004 | [SPEC-004 媒体 Provider 实现契约](specs/2026-11-20-media-provider-contract-design.zh-CN.md) | spec | 待审 · 已实现（P0–P2；diarization/签名未做） | [SPEC-003](specs/2026-11-20-media-providers-design.zh-CN.md)、R-509、R-503、R-504、R-505、R-507、R-508 |
| SPEC-005 | [SPEC-005 剪片感知](specs/2026-11-20-clip-perception-design.zh-CN.md) | spec | 调研中 · 未实现 | R-503 |
| SPEC-006 | [SPEC-006 非专业用户引导](specs/2026-11-20-novice-onboarding-design.zh-CN.md) | spec | 待审 · 部分实现（批量 compose 无入口） | [SPEC-002](specs/2026-11-20-harness-providers-design.zh-CN.md)、R-504、R-501、R-507、R-508 |
| SPEC-007 | [SPEC-007 路线图](specs/2026-11-20-roadmap.zh-CN.md) | spec | 参考 | [SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、R-503 |
| SPEC-008 | [SPEC-008 工作区整理](specs/2026-11-20-workspace-reorganization-design.zh-CN.md) | spec | 草案 · 部分实现 | 文档结构与本索引 |
| SPEC-009 | [SPEC-009 自由的媒体模型管理](specs/2026-11-22-free-media-models-design.zh-CN.md) | spec | 已定 | R-510、R-509、SPEC-003、SPEC-004 |
| SPEC-010 | [SPEC-010 参考片拆解与同款复刻](specs/2026-11-23-reference-breakdown-design.zh-CN.md) | spec | 草案 · 部分实现（breakdown sheet/内容轴未做） | R-503、R-511、R-512、[RES-001](research/2026-11-23-audio-breakdown-research.zh-CN.md)、[RES-002](research/2026-11-23-color-breakdown-research.zh-CN.md)、[RES-003](research/2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-004](research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md)、[RES-005](research/2026-11-23-product-asr-path-validation.zh-CN.md) |
| SPEC-011 | [SPEC-011 音频证据模型与原子能力](specs/2026-11-24-audio-evidence-model-design.zh-CN.md) | spec | 草案 · 部分实现（Audio Map 已产出；M/L/R 未做） | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、[RES-006](research/2026-11-24-audio-as-readable-tree.zh-CN.md)、R-512 |
| SPEC-012 | [SPEC-012 色彩证据模型与原子能力](specs/2026-11-24-color-evidence-model-design.zh-CN.md) | spec | 草案 · 已实现（证据层，2026-12-05） | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、[SPEC-011](specs/2026-11-24-audio-evidence-model-design.zh-CN.md)、R-511、[RES-002](research/2026-11-23-color-breakdown-research.zh-CN.md)、[RES-004](research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md)、[RES-007](research/2026-11-24-color-as-readable-tree.zh-CN.md)、[RES-008](research/2026-11-24-color-tree-on-real-clips.zh-CN.md) |
| SPEC-013 | [SPEC-013 可移植证据能力包（Node）](specs/2026-11-24-portable-evidence-package-design.zh-CN.md) | spec | 已定 · 已实现（M0–M4b；ONNX 未测） | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、[SPEC-011](specs/2026-11-24-audio-evidence-model-design.zh-CN.md)、[SPEC-012](specs/2026-11-24-color-evidence-model-design.zh-CN.md)、R-511、R-512、R-513、[RES-006](research/2026-11-24-audio-as-readable-tree.zh-CN.md)、[RES-007](research/2026-11-24-color-as-readable-tree.zh-CN.md)、[RES-008](research/2026-11-24-color-tree-on-real-clips.zh-CN.md) |
| SPEC-014 | [SPEC-014 素材卡透传与剪片闭环](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md) | spec | 草案 · 部分实现（Agent CLI；Studio UI 未做） | [SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、R-503、R-514、R-515、[RES-010](research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md)、[RES-011](research/2026-11-24-mechanical-signal-gaps.zh-CN.md)、[RES-012](research/2026-11-24-semantic-capability-gaps.zh-CN.md) |
| SPEC-015 | [SPEC-015 色彩复刻](specs/2026-11-23-color-replication-design.zh-CN.md) | spec | 已实现（2026-12-05，合成线 A） | [RES-014](research/2026-11-23-color-replication.zh-CN.md)、R-516、SPEC-000 |
| SPEC-016 | [SPEC-016 REA 能力迁移设计](specs/2026-11-27-rea-capability-transfer-design.zh-CN.md) | spec | 草案 · 已实现（含 G10 评测门，2026-12-05） | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、[SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[RES-017](research/2026-11-26-rea-video-breakdown-pipeline.zh-CN.md)、[RES-018](research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md)、R-511、R-512、R-513 |
| SPEC-017 | [SPEC-017 拆解证据的有效性、弃权与消费门控](specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md) | spec | 草案 · 已实现（M1–M5；T1 未测） | [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[SPEC-016](specs/2026-11-27-rea-capability-transfer-design.zh-CN.md)、[SPEC-018](specs/2026-11-27-complete-card-enrichment-design.zh-CN.md)、[RES-019](research/2026-11-27-wingman-library-capability-measurement.zh-CN.md)、[RES-018](research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md)、R-511、R-513、R-517、R-518 |
| SPEC-018 | [SPEC-018 完整素材卡与分层增强协议](specs/2026-11-27-complete-card-enrichment-design.zh-CN.md) | spec | 草案 · 已实现（M1–M4；真实厂商未测） | [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)、[SPEC-017](specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md)、[RES-019](research/2026-11-27-wingman-library-capability-measurement.zh-CN.md)、R-514、R-515、R-517、R-518 |
| SPEC-019 | [SPEC-019 素材范围与派生资产](specs/2026-11-27-range-and-derived-assets-design.zh-CN.md) | spec | 已实现（M1–M2；M3 顺延） | R-519、R-520、R-521、[SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)、[SPEC-017](specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md)、[SPEC-018](specs/2026-11-27-complete-card-enrichment-design.zh-CN.md)、[RES-020](research/2026-11-27-film-workflow-graph.zh-CN.md) |
| SPEC-020 | [SPEC-020 Harness 自动连接与首启向导](specs/2026-12-03-harness-autolink-design.zh-CN.md) | spec | 已实现 | R-522、[SPEC-001](specs/2026-11-20-install-flow-design.zh-CN.md)、[SPEC-002](specs/2026-11-20-harness-providers-design.zh-CN.md)、[SPEC-006](specs/2026-11-20-novice-onboarding-design.zh-CN.md)、[计划](plans/2026-12-03-harness-autolink.zh-CN.md) |
| SPEC-021 | [SPEC-021 首启模型可见性：WorkBuddy 内置模型与 DSH 全量模型](specs/2026-12-04-harness-model-visibility-design.zh-CN.md) | spec | 已实现 | R-523、R-522、[SPEC-020](specs/2026-12-03-harness-autolink-design.zh-CN.md)、[SPEC-002](specs/2026-11-20-harness-providers-design.zh-CN.md)、[计划](plans/2026-12-04-harness-model-visibility.zh-CN.md) |
| SPEC-022 | [SPEC-022 Harness 提问通道与计划确认](specs/2026-12-02-harness-question-loop-design.zh-CN.md) | spec | 待审 | R-503、R-511、R-515、R-525、[RES-021](research/2026-12-02-harness-question-loop.zh-CN.md) |
| SPEC-023 | [SPEC-023 宿主侧计划卡与 `plan.json` 确认门](specs/2026-12-04-host-plan-card-design.zh-CN.md) | spec | 待审 · 已实现（M1–M2） | R-525、[SPEC-022](specs/2026-12-02-harness-question-loop-design.zh-CN.md)、[RES-021](research/2026-12-02-harness-question-loop.zh-CN.md)、[RES-023](research/2026-12-02-other-design-verification.zh-CN.md)、[SPEC-019](specs/2026-11-27-range-and-derived-assets-design.zh-CN.md) |
| SPEC-024 | [SPEC-024 编辑操作 CLI 与可撤回账本](specs/2026-12-10-edit-ops-cli-design.zh-CN.md) | spec | 待审 · 已实现 | R-526、SPEC-022、SPEC-023、SPEC-025、SPEC-026、SPEC-027、SPEC-028、RES-020 |
| SPEC-025 | [SPEC-025 素材语义、用途与连续片段](specs/2026-12-10-material-semantics-design.zh-CN.md) | spec | 待审 · 未实现 | R-527、SPEC-005、SPEC-013、SPEC-014、SPEC-017、SPEC-018、SPEC-019、SPEC-023、SPEC-024、RES-020 |
| SPEC-026 | [SPEC-026 从参考片到剪辑计划](specs/2026-12-10-reference-to-plan-design.zh-CN.md) | spec | 待审 · 已实现 | R-528、R-525、SPEC-007、SPEC-010、SPEC-016、SPEC-019、SPEC-022、SPEC-023、SPEC-024、SPEC-025、RES-016、RES-020 |
| SPEC-027 | [SPEC-027 目标审片与完成判定](specs/2026-12-10-target-review-and-done-design.zh-CN.md) | spec | 待审 · 已实现 | R-529、R-525、R-528、SPEC-007、SPEC-015、SPEC-016、SPEC-017、SPEC-022、SPEC-023、SPEC-024、SPEC-025、SPEC-026、SPEC-028、RES-019 |
| SPEC-028 | [SPEC-028 Skill 与命令对齐](specs/2026-12-10-skill-command-alignment-design.zh-CN.md) | spec | 待审 · 未实现 | SPEC-000、SPEC-014、SPEC-018、SPEC-019、SPEC-022、SPEC-023、SPEC-024、SPEC-025、SPEC-026、SPEC-027、R-525～R-530 |
| SPEC-029 | [SPEC-029 面向 Agent 的机械层观察与结果回读](specs/2026-12-16-mechanical-observation-design.zh-CN.md) | spec | 草案 · 已实现 | R-531、SPEC-019、SPEC-024、SPEC-025、RES-025、RES-026 |
| SPEC-030 | [SPEC-030 全自动剪片指导性设计](specs/2026-12-16-autonomous-editing-design.zh-CN.md) | spec | 待审 · 已实现 | R-531～535、ADR-019、SPEC-029、RES-017、RES-018、RES-024～026 |
| SPEC-031 | [SPEC-031 全自动剪片详细设计](specs/2026-12-16-autonomous-editing-detailed-design.zh-CN.md) | spec | 待审 · 已实现 | R-531～535、ADR-019、SPEC-029、SPEC-030、RES-025、RES-026 |
| SPEC-032 | [SPEC-032 全自动剪片契约闭环与安全修正](specs/2026-12-18-agent-autoedit-contract-hardening-design.zh-CN.md) | spec | 待审 · 部分实现 | R-536、SPEC-031、SPEC-030、SPEC-029 |
| EX-001 | [EX-001 provider catalog 示例](specs/examples/providers.catalog.example.json) | example | 参考 | R-507 |
| EX-002 | [EX-002 媒体 catalog 示例](specs/examples/media.catalog.example.json) | example | 参考 | [SPEC-003](specs/2026-11-20-media-providers-design.zh-CN.md)、R-509 |
| TPL-001 | [TPL-001 需求设计模板](templates/requirement-design.zh-CN.md) | template | 参考 | — |
| RES-001 | [RES-001 音频拆解调研](research/2026-11-23-audio-breakdown-research.zh-CN.md) | research | 调研中 | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512 |
| RES-002 | [RES-002 色彩拆解与复刻调研](research/2026-11-23-color-breakdown-research.zh-CN.md) | research | 调研中 | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-511、R-503、[RES-001](research/2026-11-23-audio-breakdown-research.zh-CN.md) |
| RES-003 | [RES-003 音频拆解实测](research/2026-11-23-audio-breakdown-measurement.zh-CN.md) | research | 调研中 | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512、R-503、[RES-001](research/2026-11-23-audio-breakdown-research.zh-CN.md) |
| RES-004 | [RES-004 分层视觉模板生态](research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md) | research | 调研中 | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-511、R-503、[RES-002](research/2026-11-23-color-breakdown-research.zh-CN.md) |
| RES-005 | [RES-005 产品 ASR 路径复核](research/2026-11-23-product-asr-path-validation.zh-CN.md) | research | 调研中 | [RES-003](research/2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-001](research/2026-11-23-audio-breakdown-research.zh-CN.md)、[SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512 |
| RES-006 | [RES-006 音频逆向为可读树](research/2026-11-24-audio-as-readable-tree.zh-CN.md) | research | 调研中 | [RES-001](research/2026-11-23-audio-breakdown-research.zh-CN.md)、[RES-003](research/2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-005](research/2026-11-23-product-asr-path-validation.zh-CN.md)、[SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-512 |
| RES-007 | [RES-007 色彩即代码](research/2026-11-24-color-as-readable-tree.zh-CN.md) | research | 调研中 | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-511、R-503、[RES-002](research/2026-11-23-color-breakdown-research.zh-CN.md)、[RES-004](research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md) |
| RES-008 | [RES-008 真实片段上的色彩树](research/2026-11-24-color-tree-on-real-clips.zh-CN.md) | research | 调研中 | [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-511、R-503、[RES-002](research/2026-11-23-color-breakdown-research.zh-CN.md)、[RES-007](research/2026-11-24-color-as-readable-tree.zh-CN.md) |
| RES-009 | [RES-009 project_wingman 实测拆解包](research/2026-11-24-breakdown-on-project-wingman.zh-CN.md) | research | 调研中 | [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、R-513、R-511、R-512、[RES-003](research/2026-11-23-audio-breakdown-measurement.zh-CN.md)、[RES-008](research/2026-11-24-color-tree-on-real-clips.zh-CN.md) |
| RES-010 | [RES-010 project_wingman 素材库 init 实测](research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md) | research | 调研中 | [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、R-513、R-511、R-512、[RES-009](research/2026-11-24-breakdown-on-project-wingman.zh-CN.md) |
| RES-011 | [RES-011 机械信号差距](research/2026-11-24-mechanical-signal-gaps.zh-CN.md) | research | 调研中 | [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、R-513、R-511、R-512、[RES-010](research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md) |
| RES-012 | [RES-012 生成记录与语义能力差距](research/2026-11-24-semantic-capability-gaps.zh-CN.md) | research | 调研中 | [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、R-513、R-511、R-512、[RES-005](research/2026-11-23-product-asr-path-validation.zh-CN.md)、[RES-010](research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md) |
| RES-013 | [RES-013 色彩拆解与复刻调研](research/2026-11-23-color-decomposition-survey.zh-CN.md) | research | 调研中 | [RES-014](research/2026-11-23-color-replication.zh-CN.md)、[SPEC-015](specs/2026-11-23-color-replication-design.zh-CN.md)、R-516 |
| RES-014 | [RES-014 色彩复刻调研](research/2026-11-23-color-replication.zh-CN.md) | research | 调研中 | [SPEC-015](specs/2026-11-23-color-replication-design.zh-CN.md)、R-516 |
| RES-015 | [RES-015 镜头连续性、主角与素材角色](research/2026-11-25-shot-continuity-and-protagonist.zh-CN.md) | research | 调研中 | [SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、[SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)、R-503、R-511、R-514、R-515、[RES-009](research/2026-11-24-breakdown-on-project-wingman.zh-CN.md)、[RES-012](research/2026-11-24-semantic-capability-gaps.zh-CN.md) |
| RES-016 | [RES-016 新工作区的接手与剪辑计划确认](research/2026-11-25-workspace-intake-and-plan-confirmation.zh-CN.md) | research | 调研中 | [SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-007](specs/2026-11-20-roadmap.zh-CN.md)、[SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)、R-503、R-514、R-515、[RES-015](research/2026-11-25-shot-continuity-and-protagonist.zh-CN.md) |
| RES-017 | [RES-017 rea-video 拆解管线调研](research/2026-11-26-rea-video-breakdown-pipeline.zh-CN.md) | research | 调研中 | [SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-503、R-511、R-512 |
| RES-018 | [RES-018 rea-video 原子能力盘点](research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md) | research | 调研中 | [RES-017](research/2026-11-26-rea-video-breakdown-pipeline.zh-CN.md)、[SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md)、[SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md)、R-503、R-511、R-512、R-513 |
| RES-019 | [RES-019 project_wingman 素材库上的迁移能力实测](research/2026-11-27-wingman-library-capability-measurement.zh-CN.md) | research | 调研中 | [SPEC-016](specs/2026-11-27-rea-capability-transfer-design.zh-CN.md)、[RES-018](research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md)、[RES-010](research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md)、[RES-003](research/2026-11-23-audio-breakdown-measurement.zh-CN.md)、R-511 |
| RES-020 | [RES-020 成片流有向图与能力缺口](research/2026-11-27-film-workflow-graph.zh-CN.md) | research | 调研中 | SPEC-007、SPEC-010、SPEC-013、SPEC-014、SPEC-016、SPEC-017、RES-017、RES-018、RES-019 |
| RES-021 | [RES-021 Harness 提问通道与计划卡](research/2026-12-02-harness-question-loop.zh-CN.md) | research | 待审 | [SPEC-022](specs/2026-12-02-harness-question-loop-design.zh-CN.md)、[SPEC-007](specs/2026-11-20-roadmap.zh-CN.md)、[SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)、R-503、R-511、R-515 |
| RES-022 | [RES-022 区间与派生资产：实测与实现核对](research/2026-12-02-range-and-derived-assets-verification.zh-CN.md) | research | 已实测 | [SPEC-019](specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)、[SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)、[SPEC-011](specs/2026-11-24-audio-evidence-model-design.zh-CN.md)、[RES-020](research/2026-11-27-film-workflow-graph.zh-CN.md)、R-519、R-520、R-521 |
| RES-023 | [RES-023 其余设计文档中可验证项的实测](research/2026-12-02-other-design-verification.zh-CN.md) | research | 已实测 | [SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)、[SPEC-017](specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md)、[SPEC-018](specs/2026-11-27-complete-card-enrichment-design.zh-CN.md)、[SPEC-019](specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)、[SPEC-022](specs/2026-12-02-harness-question-loop-design.zh-CN.md)、[RES-021](research/2026-12-02-harness-question-loop.zh-CN.md)、[RES-022](research/2026-12-02-range-and-derived-assets-verification.zh-CN.md) |
| RES-024 | [RES-024 全自动剪片差距评估](research/2026-12-16-auto-edit-readiness.zh-CN.md) | research | 调研中 | RES-020、RES-022、SPEC-023～028、R-525～530 |
| RES-025 | [RES-025 机械层的最小能力与 Agent 所需的协助](research/2026-12-16-agent-editing-layers-review.zh-CN.md) | research | 调研中 | RES-024、SPEC-007、SPEC-017、SPEC-019、SPEC-023～028 |
| RES-026 | [RES-026 第三方 Harness 下的上下文、试剪与剪辑经验](research/2026-12-16-agent-context-trials-learning.zh-CN.md) | research | 调研中 | SPEC-029、RES-017、RES-018、RES-025 |

调研与复盘文档放在 `research/`（`RES-xxx`），使用同一套 frontmatter、ID 与索引规则；当前已导入 RES-001（音频选型）、RES-002（色彩）、RES-003（音频实测）、RES-004（分层视觉模板生态）、RES-005（产品 ASR 路径复核）、RES-006（音频逆向为可读树）、RES-007（色彩即代码）、RES-008（真实片段上的色彩树）、RES-009（project_wingman 实测拆解包）、RES-010（project_wingman 素材库 init 实测）、RES-011（机械信号差距）、RES-012（生成记录与语义能力差距）、RES-013（色彩拆解方法）、RES-014（色彩复刻闭环）、RES-015（镜头连续性、主角与素材角色）、RES-016（新工作区的接手与剪辑计划确认）、RES-017（rea-video 管线）、RES-018（rea-video 原子能力迁移）、RES-019（project_wingman 素材库上的迁移能力实测）、RES-020（成片流有向图与能力缺口）、RES-021（Harness 提问通道与计划卡）、RES-022（区间与派生资产的实测核对与 P0/P1 偏差）、RES-023（其余设计文档中可验证项的实测）、RES-024（全自动剪片差距评估）、RES-025（机械层最小能力与 Agent 所需的协助）、RES-026（第三方 Harness 下的上下文、试剪与剪辑经验）。

## 阅读顺序

1. 先看总设计的第 3 节（仓库/分支/交付）和第 8 节（需求登记）。
2. 安装与 harness 的关系看 [SPEC-001](specs/2026-11-20-install-flow-design.zh-CN.md)。
3. 要让公司 LLM/harness provider 在 GUI 里可配，看 [SPEC-002](specs/2026-11-20-harness-providers-design.zh-CN.md)。
4. 要让图片/视频/音频走多个 provider 和模型，看 [SPEC-003](specs/2026-11-20-media-providers-design.zh-CN.md)。
5. 要按接口和路由算法开工，看 [SPEC-004](specs/2026-11-20-media-provider-contract-design.zh-CN.md)。
6. 要改剪片质量，先看 [SPEC-005](specs/2026-11-20-clip-perception-design.zh-CN.md) 的“现状与证据”，再看它的开放问题。
7. 要设计非专业用户的引导，看 [SPEC-006](specs/2026-11-20-novice-onboarding-design.zh-CN.md)；重点不是教程，而是状态、错误恢复和就地操作。
8. 要做参考片拆解、色彩复刻或音频拆解，先看 [SPEC-010](specs/2026-11-23-reference-breakdown-design.zh-CN.md) 的阶段性任务，再看 [SPEC-011](specs/2026-11-24-audio-evidence-model-design.zh-CN.md) 的音频证据模型与原子能力目录、[SPEC-012](specs/2026-11-24-color-evidence-model-design.zh-CN.md) 的色彩证据模型与“粗打标 + 按需拆解”目录，然后看 [RES-001](research/2026-11-23-audio-breakdown-research.zh-CN.md) 的音频选型、[RES-003](research/2026-11-23-audio-breakdown-measurement.zh-CN.md) 的音频实测边界、[RES-005](research/2026-11-23-product-asr-path-validation.zh-CN.md) 的产品 ASR 路径复核、[RES-006](research/2026-11-24-audio-as-readable-tree.zh-CN.md) 的音频树表示与可逆边界、[RES-002](research/2026-11-23-color-breakdown-research.zh-CN.md) 的色彩实测结论、[RES-004](research/2026-11-23-layered-visual-template-ecosystem.zh-CN.md) 的分层视觉模板生态路线、[RES-007](research/2026-11-24-color-as-readable-tree.zh-CN.md) 的“调色即代码”树格式与逆向边界，以及 [RES-008](research/2026-11-24-color-tree-on-real-clips.zh-CN.md) 的两段真实片段拆解、时间留出与跨素材迁移实测。要把这些能力做成可搬走的独立包、定包结构与阶段任务，再看 [SPEC-013](specs/2026-11-24-portable-evidence-package-design.zh-CN.md)；包落地后的真实成片结果与两个契约缺陷见 [RES-009](research/2026-11-24-breakdown-on-project-wingman.zh-CN.md)，素材库级 init 的去重、成本与三个真实缺陷见 [RES-010](research/2026-11-24-breakdown-library-init-on-project-wingman.zh-CN.md)；下一轮可确定性补齐的机械信号见 [RES-011](research/2026-11-24-mechanical-signal-gaps.zh-CN.md)，生成记录、旧/导入素材与 VLM/ASR 的边界见 [RES-012](research/2026-11-24-semantic-capability-gaps.zh-CN.md)。要把已经算出的卡透传到素材库 UI、并用 `openfilm breakdown` 与 `breakdown` 技能接进 LLM 剪片闭环，再看 [SPEC-014](specs/2026-11-25-material-cards-ui-and-agent-loop-design.zh-CN.md)。
9. 要把参考片的色彩拆成模板并给素材一键同款，先看 [RES-013](research/2026-11-23-color-decomposition-survey.zh-CN.md) 的方法精度、工具许可与实测计划，再看 [RES-014](research/2026-11-23-color-replication.zh-CN.md) 的产品闭环，最后看 [SPEC-015](specs/2026-11-23-color-replication-design.zh-CN.md) 的格式与接口。
10. 要按步骤实现色彩复刻，看 [计划](plans/2026-11-23-color-replication.zh-CN.md)；计划文件不入全量索引，统一由 [plans/README.md](plans/README.md) 约定。
11. 要判断“镜头不连续、不知道主角、分不清素材/参考”该补切帧还是补工作区，先看 [RES-015](research/2026-11-25-shot-continuity-and-protagonist.zh-CN.md) 的四层契约、优先级与 project_wingman 回归项。
12. 要判断“新工作区该不该先确认剪辑计划、为什么 agent 会闷头做 26 分钟”，先看 [RES-016](research/2026-11-25-workspace-intake-and-plan-confirmation.zh-CN.md) 的触发条件、计划合同（`preserve[]` / 破坏性 diff / 批准状态）与 P0–P2 落地层次。
13. 要判断 rea-video 的哪些原子能力值得迁到我们的参考片拆解，先看 [RES-017](research/2026-11-26-rea-video-breakdown-pipeline.zh-CN.md) 的流水线全景，再看 [RES-018](research/2026-11-26-rea-video-atomic-capabilities.zh-CN.md) 的意图对比、迁移分级与 P0–P2 路线，最后看 [SPEC-016](specs/2026-11-27-rea-capability-transfer-design.zh-CN.md) 的能力契约、算法与评测门槛，以及[实施文档](plans/2026-11-27-rea-capability-transfer.zh-CN.md) 的文件地图与任务顺序。迁移后在真实素材库上的失效面见 [RES-019](research/2026-11-27-wingman-library-capability-measurement.zh-CN.md)，对应的通用有效性模型、弃权规则、消费门控与跨语料标定方法见 [SPEC-017](specs/2026-11-27-breakdown-evidence-validity-design.zh-CN.md)；要把廉价投影卡与独立探针合成一张可被模型消费、并能按成本选择性增强的完整卡，见 [SPEC-018](specs/2026-11-27-complete-card-enrichment-design.zh-CN.md)；要把“这条素材只有 3.2–6.8 秒能用”变成可查询、可重跑、可按需物化的区间与派生资产，见 [SPEC-019](specs/2026-11-27-range-and-derived-assets-design.zh-CN.md)。
14. 要让 Agent 在第三方 Harness 下读懂工程、试剪、审片并交付，先看 [SPEC-030](specs/2026-12-16-autonomous-editing-design.zh-CN.md) 的分层原则，再按 [SPEC-031](specs/2026-12-16-autonomous-editing-detailed-design.zh-CN.md) 的字段、命令与验收用例实现；机械观察的动机与反例见 [SPEC-029](specs/2026-12-16-mechanical-observation-design.zh-CN.md)。

## Superpowers 工作流

1. **brainstorm**：先确认问题、边界和非目标。
2. **spec**：写 `specs/YYYY-MM-DD-<topic>-design.zh-CN.md`，带 `id/type/status/date/related` frontmatter；在总设计第 8 节登记新的 `R-xxx`。
3. **plan**：写 `plans/YYYY-MM-DD-<feature>.md`，明确 spec 路径、任务清单与验证命令。
4. **worktree**：从本地 `dev` 开隔离工作区（`git -C <repo> worktree add .worktrees/<branch> -b <branch> dev`）；分支用 `feat/R-xxx-*`、`fix/R-xxx-*`、`release/<version>`。
5. **执行 / TDD**：subagent-driven 或 inline；新行为先写失败测试。
6. **评审与验证**：跑测试、typecheck、`pnpm check:docs`；评审通过后用 `--no-ff` 合并回 `dev`。

## 文档约定

- 所有“现状”都必须能落到文件、命令或实测输出；推测写在“开放问题”。
- 所有“方案”都要写清：改哪个模块、走哪个 IPC、失败了怎么回滚。
- 设计文档不直接改代码；代码改动走分支提交或 `patches/`。
- 新需求先登记 `R-xxx`，编号不复用。
- 每份 `specs/`、`research/` 文档都要有 frontmatter；`ops/` 模板例外（会被流水线原样复制）。
- 迁移、重命名或新增文档后运行 `pnpm check:docs`；断链、重复 ID、索引缺失都会让它失败。

## 新增需求

1. 先在 [SPEC-000](specs/2026-11-20-custom-client-design.zh-CN.md) 第 8 节登记 `R-xxx`，不要先写代码。
2. 复制 [TPL-001 模板](templates/requirement-design.zh-CN.md) 为 `specs/YYYY-MM-DD-<topic>-design.zh-CN.md`。
3. 必须写“现象与证据”“失败恢复”“测试与验收”；没有证据的推测放“开放问题”。
4. 在本文的全量索引登记 ID、路径、类型、状态与关联需求。
5. 评审通过后再拆分支；代码改动走 `feat/R-xxx-*` / `fix/R-xxx-*`，交付走 `release/<version>`。

编号沿用现有分段，不跨段复用：

| 段 | 用途 |
| --- | --- |
| `R-0xx` | 品牌、身份、数据目录 |
| `R-1xx` | Agent 接入、模型网关 |
| `R-2xx` | Studio / 工作台 UI |
| `R-4xx` | 打包、发布、交付 |
| `R-5xx` | 首次运行、harness/provider、引导、剪辑工作流、安全 |

## 其他文档位置

- 交付与运维：`docs/ops/releases/`（例如 `TEMPLATE.md`）。
- 开发流程（分支、编号、合并检查表）：[dev-sop.zh-CN.md](../ops/dev-sop.zh-CN.md)。
- 品牌资源：`docs/assets/`（logo、按钮、预览图）。
- 项目命令与目录地图：根目录 [CLAUDE.md](../../CLAUDE.md)；`AGENTS.md` 指向它。
- 计划文件约定：[plans/README.md](plans/README.md)。
