# 设计文档索引

> 状态：持续更新  
> 基线：OpenFilm 0.4.0，commit `715c3a6`  
> 原则：设计文档只增不删；被推翻的结论保留，并在 ADR 里写原因。

这份索引把“已经定下来的交付规则”和“还在评审/调研的设计”分开。实现前先看这里的**状态**，不要把草案当成已承诺的需求。

## 文档

| 文档 | 主题 | 状态 | 关联需求 |
| --- | --- | --- | --- |
| `openfilm-custom-client.zh-CN.md` | 定制客户端总设计：基线、分支、交付、补丁、打包 | 草案 v0.2 | R-001…R-509 |
| `install-flow.zh-CN.md` | 安装包与首次运行：多 harness、安装顺序拆分、首次打通 | 待审 | R-501、R-506、R-507、R-403 |
| `harness-providers.zh-CN.md` | 多 harness 的 provider/模型/密钥；内置 provider 一键打通 | 待审 | R-502、R-506、R-507、R-508 |
| `media-providers.zh-CN.md` | 图片/视频/音频的扁平 provider、模型能力与候选路由 | 待审 | R-509、R-503 |
| `media-provider-contract.zh-CN.md` | 媒体 Provider 实现契约：扁平 provider、能力匹配、路由算法、accepted 守卫、代码骨架 | 待审 | R-509、R-503、R-508 |
| `clip-perception.zh-CN.md` | 素材全片盘点、二次观察、音频语义、参考片排除 | 调研中 | R-503 |
| `novice-onboarding.zh-CN.md` | 非专业用户的嵌入式引导、状态恢复、模型与风险 | 待审 | R-504、R-508 |
| `providers.catalog.example.json` | 内置 provider catalog 示例 | 参考 | R-507 |
| `research/` | 原版 OpenFilm 的按钮清单、旅程原型与界面清单（调研原始产物） | 参考 | — |
| `media.catalog.example.json` | 媒体 provider/模型/路由示例 | 参考 | R-509 |
| `REQUIREMENT-TEMPLATE.md` | 新需求设计模板 | 模板 | — |

## 阅读顺序

1. 先看总设计的第 3 节（仓库/分支/交付）和第 8 节（需求登记）。
2. 安装与 harness 的关系看 `install-flow.zh-CN.md`。
3. 要让公司 LLM/harness provider 在 GUI 里可配，看 `harness-providers.zh-CN.md`。
4. 要让图片/视频/音频走多个 provider 和模型，看 `media-providers.zh-CN.md`。
5. 要按接口和路由算法开工，看 `media-provider-contract.zh-CN.md`。
6. 要改剪片质量，先看 `clip-perception.zh-CN.md` 的“现状与证据”，再看它的开放问题。
7. 要设计非专业用户的引导，看 `novice-onboarding.zh-CN.md`；重点不是教程，而是状态、错误恢复和就地操作。

## 约定

- 所有“现状”都必须能落到文件、命令或实测输出；推测写在“开放问题”。
- 所有“方案”都要写清：改哪个模块、走哪个 IPC、失败了怎么回滚。
- 所有“需求”都要回到总设计第 8 节登记，编号不复用。
- 设计文档不直接改代码；代码改动仍然走 `patches/` 或分支提交。

## 新增需求

1. 先在 `openfilm-custom-client.zh-CN.md` 第 8 节登记 `R-xxx`，不要先写代码。
2. 复制 `REQUIREMENT-TEMPLATE.md` 为 `docs/design/<topic>.zh-CN.md`。
3. 必须写“现象与证据”“失败恢复”“测试与验收”；没有证据的推测放“开放问题”。
4. 更新本索引的状态和关联需求。
5. 评审通过后再拆分支；代码改动走 `feat/R-xxx-*` / `fix/R-xxx-*`，交付走 `release/<version>`。

编号沿用现有分段，不跨段复用：

| 段 | 用途 |
| --- | --- |
| `R-0xx` | 品牌、身份、数据目录 |
| `R-1xx` | Agent 接入、模型网关 |
| `R-2xx` | Studio / 工作台 UI |
| `R-4xx` | 打包、发布、交付 |
| `R-5xx` | 首次运行、harness/provider、引导、剪辑工作流、安全 |