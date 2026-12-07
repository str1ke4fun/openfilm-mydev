# Release <version>

每次交付复制本文件为 `docs/ops/releases/<version>.md`，填完再发安装包。

## 交付件

| 项 | 值 |
| --- | --- |
| 产品名 |  |
| 版本 | `0.4.0-custom.1` |
| Tag | `v0.4.0-custom.1` |
| Commit |  |
| 构建时间 |  |
| 构建人 / CI |  |
| 平台 / 架构 | win32 / x64 |
| 安装包 | `OpenFilm-Setup-<version>-x64.exe` |
| Release bundle | `OpenFilm-<version>-win-x64.zip` |
| 大小 |  |
| SHA-256 |  |
| 签名 | 是 / 否（说明） |
| 更新源 | 无 / URL |
| 上游基线 | OpenFilm 0.4.0 (`715c3a6`) |
| Provider catalog | `apps/desktop/resources/providers.catalog.json`（catalog version: ） |
| 包含 | 安装包、`SHA256SUMS.txt`、`release.json`、`setup/`、release notes |

## 包含的需求

- R-xxx：
- R-xxx：

## 验证

- [ ] 干净 Windows 用户安装（无需管理员）
- [ ] 首次启动、窗口正常
- [ ] `setup/preflight.ps1` 在干净用户上通过，或明确记录 harness 缺失
- [ ] release bundle 内容完整（安装包、SHA256SUMS、release.json、setup、notes）
- [ ] DSH NEXT 场景（见设计文档 9.3）
- [ ] 卸载后残留符合预期
- [ ] 数据目录、协议、端口与旧版本不冲突
- [ ] 版本号与 tag、`apps/desktop/package.json` 一致

## 已知问题

- 

## 发布记录

- 发布时间：
- 发布渠道：内部 / GitHub Release / 其他
- 回滚方式：