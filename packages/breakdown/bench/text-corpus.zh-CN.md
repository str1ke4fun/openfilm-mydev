# 文字真实语料标注协议

本文档描述 `bench/text.mjs --manifest` 使用的语料、标注格式与运行方式。媒体文件不进入仓库，只提交 manifest 与标注，与运镜、转场语料同一原则。

## 1. 语料构成

共 10 条带字幕或包装文字的片段，每条 15–60 秒：

| 类别 | 条数 | 要求 |
| --- | --- | --- |
| 中文硬字幕 | 4 | 单行或双行，字号稳定，含标点 |
| 英文硬字幕 | 3 | 单行，含大小写与缩写 |
| 贴纸/角标 | 2 | 固定位置，含品牌或活动文字 |
| 屏幕内容 | 1 | 录屏、截图或 PiP，文字随界面变化 |

前 7 条用于调参，后 3 条只跑一次，结果直接记录。片段以字幕清晰、无强动态背景为入选条件；遮挡超过一半、文字持续滚动或逐字出现的片段从测试集移除并备注。

## 2. 标注内容

manifest 每条片段内联 `truth.captions`：

```json
{
  "name": "sub-zh-01",
  "path": "media/sub-zh-01.mp4",
  "sha256": "……64 位十六进制……",
  "duration": 32.5,
  "tech": { "fps": 25, "width": 1920, "height": 1080 },
  "truth": {
    "captions": [
      { "t0": 1.2, "t1": 3.8, "text": "这是第一句字幕", "bbox": [0.25, 0.82, 0.5, 0.08] }
    ]
  }
}
```

- `text` 按屏幕实际显示逐字转写，标点、大小写保留；无法辨认的字符写 `�` 并在复核记录里注明。
- `bbox` 为归一化 `[x, y, w, h]`，取文字外接框；双行字幕标整块。
- `t0`/`t1` 为字幕出现的首末帧时间，按 25 帧步进允许 ±0.04 秒误差。
- `sha256` 用于确认跑的是标注时那份文件；不匹配时应重新标注。
- 每条字幕由第二人复核；分歧超过 10% 字符或 bbox IoU 低于 0.9 时重新标注。

## 3. OCR provider

本仓库没有内置 OCR 引擎；`bench/text.mjs` 通过 `--ocr` 加载宿主提供的模块。模块导出 `createOcrProvider()`（返回 `{ ocr }`）或直接导出 `ocr` 函数：

```js
// my-ocr.mjs
export async function createOcrProvider() {
  return {
    async ocr(src, opts) {
      // 返回 [{ t, text, bbox: [x, y, w, h], confidence }]
      return [];
    },
  };
}
```

```bash
node packages/breakdown/bench/text.mjs \
  --manifest packages/breakdown/bench/text-corpus.json \
  --ocr ./my-ocr.mjs \
  --json out/text.json
```

`src` 为 `SourceRef`，`opts` 含 `start`、`end`、`fps`、`max`、`width`；provider 应按这些参数自行抽帧或调用识别服务。

## 4. 运行与门槛

- 字符准确率（Levenshtein 归一化）≥ 0.85（目标 0.90）。
- 字幕 bbox IoU ≥ 0.70。
- 轨道纯度 ≥ 0.80：一条预测轨道只对应一条标注字幕，且字符准确率 ≥ 0.80。
- 字体像素相对误差 ≤ 20%（合成用例；真实用例只报告）。
- 未达门槛时，OCR 记录只应暴露 `estimated` 置信度与 `low-confidence` 警告；bench 以退出码 1 报告失败。
- 无 OCR provider 时，真实分支标记 `skipped`，不产生可引用的真实指标。

## 5. 当前状态

合成 bench 已通过：字符准确率 0.967、bbox IoU 0.962、轨道纯度 1.000、字体误差 2.0%，20 个贴纸/PiP/截图用例全部检出。合成集包含一条故意降级的字幕（漏一字、框偏移 1%），用于验证指标确实在计算而不是恒为 1。

真实语料尚未录入：本仓库不包含媒体，也没有可用的 OCR provider；`text-corpus.json` 在第一次采集并接入宿主 OCR 后提交。在此之前 `--manifest` 只验证格式，`--ocr` 缺失时真实分支明确跳过。
