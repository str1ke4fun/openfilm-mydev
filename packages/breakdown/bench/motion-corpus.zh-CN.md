# 运镜真实语料标注协议

本文档描述 `bench/motion.mjs --manifest` 使用的语料与标注格式。媒体文件不进入仓库，只提交 manifest 与标注，和转场语料同一原则。

## 1. 语料构成

共 20 条 8–20 秒片段，机位类别手工标注：

| 类别 | 条数 | 要求 |
| --- | --- | --- |
| 固定 | 4 | 三脚架或稳定器，画面静止 |
| 横移/俯仰 | 4 | 匀速或缓起缓停，位移可见 |
| 推近 | 4 | 光学或后期推近，主体持续放大 |
| 拉远 | 4 | 光学或后期拉远，主体持续缩小 |
| 手持 | 4 | 明显抖动或呼吸感，无稳定器 |

前 15 条用于调参，后 5 条只跑一次，结果直接记录。类别按整条片段标注；一条片段可含一个主运镜，跨类别镜头从测试集移除并备注。

## 2. 标注内容

manifest 每条片段内联一条 `truth`：

```json
{
  "name": "pan-01",
  "path": "media/pan-01.mp4",
  "sha256": "……64 位十六进制……",
  "duration": 12.4,
  "tech": { "fps": 30, "width": 1920, "height": 1080 },
  "truth": { "camera": "pan" }
}
```

- `camera` 只用 `static | pan | tilt | push-in | pull-out | handheld`；`kenBurns` 为真时写 `ken-burns`。
- 可选 `zoomPerSec`（分数/秒）与 `panPxPerSec` 用于参数误差；只在可精确测量的合成或后期运镜片段上填写。
- 可选 `kenBurns: true` 表示该条应按 Ken Burns 评分；此时 `camera` 写 `ken-burns`，并提供 `zoomPerSec` 与 `panPxPerSec`。bench 会同时跑 `kenburns`。
- `sha256` 用于确认跑的是标注时那份文件；不匹配时应重新标注。

## 3. 运行与门槛

```bash
node packages/breakdown/bench/motion.mjs --manifest packages/breakdown/bench/motion-corpus.json --json out/motion.json
```

- 摄像机类别一致率 ≥ 0.70（目标 0.80）。
- Ken Burns 缩放相对误差 ≤ 10%，平移绝对误差 ≤ 2 px/s。
- 黑边合成样本 100%。
- 60 秒分析耗时 ≤ 1× 实时；超预算只降低 `sampleFps` / `sampleMax`，不改算法，降级参数写进报告。

## 4. 当前状态

合成 bench 已通过：类别准确率 1.00，Ken Burns 缩放误差 0.7%、平移误差 1.00 px/s，黑边 3/3，60 秒分析约 0.04× 实时。真实语料尚未录入：本仓库不包含媒体，`motion-corpus.json` 在第一次采集后提交；在此之前 `--manifest` 只验证格式，不产生可引用的真实指标。
