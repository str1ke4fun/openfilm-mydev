# 转场真实语料标注协议

本文档描述 `bench/transitions.mjs --manifest` 使用的语料与标注格式。媒体文件不进入仓库，只提交 manifest 与标注；这样基准可复核，又不会把版权素材带进发行物。

## 1. 语料构成

共 20 条 10–30 秒片段：

| 类别 | 条数 | 要求 |
| --- | --- | --- |
| 口播 | 4 | 固定机位为主，至少 6 个切点 |
| 混剪 | 4 | 快节奏，含闪切与跳剪 |
| 广告 | 4 | 含叠化/划像/淡入淡出 |
| Vlog | 4 | 手持、自然光，含软切 |
| 教程 | 4 | 录屏或画中画，含界面切换 |

标注集与测试集各 10 条。阈值只在标注集上调；测试集只跑一次，结果直接记录。

## 2. 标注内容

每条片段一个 JSON：

```json
{
  "duration": 18.4,
  "transitions": [
    { "t0": 4.0, "t1": 4.4, "kind": "dissolve" },
    { "t0": 9.8, "t1": 9.8, "kind": "cut" }
  ]
}
```

- `kind` 只用 `cut | dissolve | fade | wipe | flash | jump`。
- 硬切 `t0 === t1`；软切记录真实起止，误差不超过 0.05 秒。
- 每个切点两人独立标注，分歧回看原片后取一致值；仍不一致时从测试集移除并在 manifest 备注。
- 不标“没有转场”的时间段：未列出的边界视为无事件。

## 3. manifest

`bench/corpus.json`（示例，不提交媒体）：

```json
{
  "version": 1,
  "clips": [
    {
      "name": "talking-01",
      "path": "media/talking-01.mp4",
      "sha256": "……64 位十六进制……",
      "duration": 18.4,
      "truthPath": "ground-truth/transitions/talking-01.json"
    }
  ]
}
```

- `path`、`truthPath` 相对 manifest 所在目录。
- `sha256` 用于确认跑的是标注时那份文件；不匹配时应重新标注，而不是继续跑。
- 运行：`node packages/breakdown/bench/transitions.mjs --manifest packages/breakdown/bench/corpus.json --json out/transitions.json`。
- 门槛：±0.1 秒边界 F1 ≥ 0.85（目标 0.90），转场族准确率 ≥ 0.70（目标 0.80）。低于门槛时先实现 `cutTrack`，不扩大转场细分。

## 4. 当前状态

合成 bench 已通过（切点 F1 1.00，六类全对）。真实语料尚未录入：本仓库不包含媒体，`corpus.json` 在第一次采集后提交；在此之前 `--manifest` 只验证格式，不产生可引用的真实指标。
