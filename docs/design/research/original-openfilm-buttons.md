# 原版 OpenFilm 0.4.0 按钮交互清单（按旅程）

> 来源：OpenFilm 0.4.0 上游（代码事实）  
> 生成日期：2026-11-21  
> 规模：14 个界面、287 条交互；每条均带代码证据。

读法：`入口 → 动作 → 结果；失败/禁用 → 证据`。同一界面首次出现时展开全部交互，后续旅程只引用，不重复。

## 旅程总览

- **U1 启动 → 打开/新建项目 → 导入素材 → 拖上时间线 → 修剪 → 字幕 → 导出**
  - 顺序：OF-LAUNCHER → OF-PROJECTS → OF-SHELL → OF-MEDIA → OF-TIMELINE → OF-INSPECTOR → OF-CAPTIONS → OF-EXPORT
- **U2 选片段 → 调色 → 对比原片 → 导出**
  - 顺序：OF-TIMELINE → OF-COLOR → OF-VIEWER → OF-EXPORT
- **U3 放映 → 指时刻/选段/圈画面 → 在 Agent 对话里说要改什么**
  - 顺序：OF-SCREENING → OF-AGENT
- **U4 画布生成素材 → 连线 → 送到剪辑 → 粗剪**
  - 顺序：OF-CANVAS → OF-TIMELINE
- **U5 Agent 对话 → 权限/提问 → 改动项目 → 撤销这一轮**
  - 顺序：OF-AGENT → OF-SHELL → OF-TIMELINE
- **U6 设置 → 连接服务/智能体 → 字幕转写或画布生成可用**
  - 顺序：OF-SETTINGS → OF-CAPTIONS → OF-CANVAS → OF-COLOR
- **U7 项目库管理：打开 / 重命名 / 复制 / 移动 / 删除**
  - 顺序：OF-LAUNCHER → OF-PROJECTS
- **U8 素材库/模板/音乐 → 试用 → 放入影片**
  - 顺序：OF-MEDIA → OF-VIEWER → OF-TIMELINE
- **U9 调整工作台布局并保存；查看/恢复版本**
  - 顺序：OF-SHELL

## U1 启动 → 打开/新建项目 → 导入素材 → 拖上时间线 → 修剪 → 字幕 → 导出

### OF-LAUNCHER 启动页 / 资源中心

进入：启动应用且地址中没有项目；点顶部 OpenFilm 标志→全部项目…；桌面版新建标签页

- **项目** [tab] → 把资源中心切到项目列表 → 右侧显示项目浏览器（ProjectsView）；失败/禁用：无特定失败提示 `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:44`
- **示例** [tab] → 把资源中心切到示例画廊（ExamplesGallery） → 显示示例卡片；可从示例开始一个项目，或在已有项目里用示例画布；失败/禁用：示例列表读取失败由画廊自身提示 `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:45`
- **剪辑** [button] → 新建一个未命名项目，并指定打开在剪辑工作台 → 创建项目文件夹、写入 film.html，进入编辑器；失败/禁用：创建失败时提示 projects.localProjectFailed `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:49`
- **画布** [button] → 新建一个未命名项目，并指定打开在画布工作台 → 创建项目并进入画布（openOn(project.id, 'canvas')）；失败/禁用：创建失败时提示 projects.localProjectFailed `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:50`
- **登录 OpenFilm** [button] → 发起 OpenFilm 账号登录（浏览器完成） → 登录中显示 projects.accountSigningIn；成功后账号卡片显示头像与名字；失败/禁用：登录失败由账号服务返回，界面保持本地账户 `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:61-87`
- **新建项目** [button] → 以“Untitled/Untitled 2…”创建项目并立即打开 → 项目写入最近列表并进入编辑器；失败/禁用：创建失败时底部 flash 提示 projects.localProjectFailed `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:763`
- **打开文件夹** [button] → 打开系统文件夹选择器；有 film.html 则作为项目打开，没有则询问是否新建 film.html → 进入项目，或弹出“在此开始影片”确认框；失败/禁用：文件夹不可读/不是项目时提示 projects.openFolderFailed；无系统对话框时改用 Studio 文件夹浏览器 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:767`
- **从 GitHub 获取** [button] → 打开 GitHub 对话框，填入仓库地址并复制为本地项目 → 完成后打开该项目；失败/禁用：GitHub 对话框内提示具体克隆/网络错误 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:771`
- **搜索项目和文件夹** [input] → 按名称过滤当前文件夹内容 → 列表实时过滤；搜索中显示“搜索结果”面包屑；失败/禁用：无结果时显示 projectBrowser.empty / library.noMatches `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:809`
- **新建文件夹** [button] → 在当前层级创建项目文件夹 → 列表出现可重命名的新文件夹；失败/禁用：创建失败时保留原列表并提示删除/重命名错误 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:819`
- **更多** [menu-item] → 打开批量菜单（复制、剪切、粘贴、移动到文件夹、删除等） → 菜单打开；命令作用于当前选中项；失败/禁用：无可执行项时仅显示可用命令 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:822`
- **回收站** [button] → 切换到 OpenFilm 回收站视图 → 显示可还原/永久删除的文件、项目与技能；失败/禁用：读取失败由回收站视图提示 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:824`
- **关闭** [button] → 关闭资源中心，回到当前项目 → 窗口关闭；失败/禁用：没有项目时该按钮不出现 `packages/openfilm/studio/ui/src/components/ProjectsLibrary.tsx:536`
- **Esc 关闭资源中心**（Escape） [shortcut] → 关闭窗口 → 回到编辑器或空启动页；失败/禁用：有确认框时 Esc 先交给确认框 `packages/openfilm/studio/ui/src/components/ProjectsLibrary.tsx:299-304`
- **拖入项目文件夹** [input] → 把拖入的文件夹作为项目打开 → 进入项目；没有 film.html 时询问是否新建；失败/禁用：取不到路径时提示 projects.dropFolder `packages/openfilm/studio/ui/src/components/ProjectsLibrary.tsx:452-462`
- **隐藏社区消息** [button] → 把该消息记入 localStorage 并隐藏 → 消息卡消失，之后不再显示同一条；失败/禁用：localStorage 不可用时仅本次隐藏 `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:112-124`
- **OpenFilm {version} · 看看新功能** [button] → 打开 What's New → 显示本版本更新说明；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectsSidebar.tsx:136-143`

### OF-PROJECTS 项目浏览器 / 项目卡片

进入：资源中心 → 项目；项目卡片的“全部项目…”；桌面版打开项目（CmdOrCtrl+O）

- **项目/文件夹（单击）** [button] → 选中该项；⌘/Ctrl 多选，Shift 连选，Shift+方向键在范围内移动 → 底部显示已选数量；更多菜单作用于整个选择；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:600-618`
- **项目（双击）** [button] → 打开该项目；文件夹则进入文件夹 → 进入编辑器或进入该文件夹；失败/禁用：项目缺失时提示 projects.missingFilmOpen / missingOpen；打开失败提示 openFolderFailed `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:608-611`
- **…（项目菜单）** [menu-item] → 打开该项目（或整个多选）的固定顺序菜单 → 菜单打开，命令作用于当前选择；失败/禁用：缺失项目的菜单改为“定位/从列表中移除” `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:567-583`
- **打开** [menu-item] → 打开项目 → 进入编辑器；失败/禁用：同双击打开 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:96`
- **重命名**（F2） [menu-item] → 就地编辑项目名，Enter/失焦提交，Esc 取消；服务端会清理文件系统非法字符 → 项目名与文件夹名一起改；标签页标题同步；失败/禁用：Agent 运行中、导出中、Windows 文件夹被占用、重名时分别提示；失败回滚旧名 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:97`
- **复制工程** [menu-item] → 复制整个项目文件夹，命名“{name} 副本”并打开副本 → 副本出现在列表并进入编辑器；失败/禁用：失败提示 duplicateFailed；项目已不存在时刷新列表 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:98`
- **剪切** [menu-item] → 把项目放入剪切板（移动语义） → 卡片变淡；可在文件夹上“粘贴到此处”；失败/禁用：缺失项目不可剪切 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:99`
- **移到文件夹** [menu-item] → 打开移动对话框，选择目标文件夹 → 项目归入该文件夹；失败/禁用：移动失败时恢复列表 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:100`
- **更换封面…** [menu-item] → 打开封面选择器，为项目卡片挑一张图 → 卡片与最近项目列表刷新为新封面；失败/禁用：失败提示 projects.coverFailed `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:101`
- **设定当前帧为封面** [menu-item] → 把预览当前帧作为项目封面 → 项目卡片与顶栏卡片显示新封面；失败/禁用：失败提示 projects.coverFailed `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:102`
- **恢复自动封面** [menu-item] → 清除自定义封面，回到影片中间帧 → 卡片重新显示自动封面；失败/禁用：失败提示 projects.coverFailed `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:103`
- **在文件管理器中显示** [menu-item] → 在访达/资源管理器中打开项目文件夹 → 系统文件管理器聚焦该文件夹；失败/禁用：无项目文件夹时不可用 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:104`
- **定位…** [menu-item] → 选择项目现在所在文件夹，重新关联 → 项目恢复可用；列表刷新；失败/禁用：该文件夹没有 film.html 时提示 projects.locateNoFilm；失败提示 locateFailed `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:105`
- **从列表中移除** [menu-item] → 只从列表移除，保留磁盘剩余文件 → 卡片消失，磁盘不删；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:106`
- **删除** [menu-item] → 确认后把项目文件夹移到系统回收站 → 卡片消失；相关标签页关闭；若是当前项目则离开；失败/禁用：Agent 运行中先提示 agentRunningDelete；Windows 回收站拒收时提示原因；失败回滚卡片 `packages/openfilm/studio/ui/src/components/ProjectMenu.tsx:107-111`
- **后退 / 前进** [button] → 在访问过的文件夹之间前后移动 → 面包屑与列表更新；失败/禁用：无更多历史时按钮禁用 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:783-784`
- **文件夹路径（面包屑）** [button] → 点击任一级回到该文件夹；也可把项目拖到面包屑上移动 → 列表切到该层；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:789-798`
- **名称 / 最近打开 / 时长（排序）** [button] → 按该列排序 → 列表顺序改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:830-849`
- **新建项目（空文件夹）** [button] → 在该文件夹内新建项目 → 创建并打开项目；失败/禁用：创建失败提示 localProjectFailed `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:868-872`
- **移动到文件夹 · 移动** [button] → 提交项目/文件夹的移动 → 列表与文件夹计数更新；失败/禁用：失败恢复原位置 `packages/openfilm/studio/ui/src/components/ProjectsView.tsx:1150-1220`

### OF-SHELL 编辑器外壳 / 顶栏与全局入口

进入：打开任一项目；桌面版标签页；资源中心关闭后

- **设置**（CmdOrCtrl+,） [menu-item] → 打开 Settings 的 General 页 → Settings 对话框出现；失败/禁用：无 `packages/openfilm/studio/ui/src/components/AppMenu.tsx:158-160`
- **社区** [menu-item] → 打开 Community 窗口 → 社区窗口出现；失败/禁用：无 `packages/openfilm/studio/ui/src/components/AppMenu.tsx:162-165`
- **加入社群** [menu-item] → 向右展开社群/创作者账号的二级菜单（官方社区与作者） → 二级菜单出现；失败/禁用：无 `packages/openfilm/studio/ui/src/components/AppMenu.tsx:167-187`
- **反馈** [menu-item] → 在新标签页打开反馈链接 → 菜单关闭，外部页面打开；失败/禁用：无 `packages/openfilm/studio/ui/src/components/AppMenu.tsx:173`
- **Star on GitHub** [menu-item] → 在新标签页打开 OpenFilm GitHub 仓库 → 菜单关闭，外部页面打开；失败/禁用：无 `packages/openfilm/studio/ui/src/components/AppMenu.tsx:174`
- **项目卡片（点项目名/箭头）** [button] → 打开项目卡片：封面、时长、画幅、帧率、片段数、文件夹路径 → 卡片弹层打开；失败/禁用：封面加载失败会重试；项目信息不可读时只显示项目名 `packages/openfilm/studio/ui/src/components/ProjectTitle.tsx:54-66`
- **重命名**（F2） [button] → 进入顶栏标题的行内重命名 → 标题变输入框，Enter/失焦提交；失败/禁用：重名/Agent 运行/导出中/文件夹占用时 toast 说明并回滚 `packages/openfilm/studio/ui/src/components/ProjectCard.tsx:149`
- **设定当前帧为封面** [button] → 把预览当前帧设为项目封面 → 卡片与项目列表封面刷新；失败/禁用：失败提示 projects.coverFailed `packages/openfilm/studio/ui/src/components/ProjectCard.tsx:150`
- **打开文件夹** [button] → 在系统文件管理器中显示项目文件夹 → 系统文件管理器打开；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectCard.tsx:151`
- **全部项目…** [button] → 打开资源中心的项目库 → 资源中心出现；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectCard.tsx:170-174`
- **其它已打开（切换/关闭标签页）** [button] → 点项目名切到该标签页；点 × 关闭该标签页 → 焦点/窗口切换；关闭后标签页消失；失败/禁用：Agent 运行中的关闭由桌面端策略处理 `packages/openfilm/studio/ui/src/components/ProjectCard.tsx:155-169`
- **布局** [menu-item] → 打开布局菜单：预览/资源库/图层/时间轴/检查器/对话 → 菜单打开，当前布局以缩略图显示；失败/禁用：布局编辑中按钮禁用 `packages/openfilm/studio/ui/src/components/ProjectLayoutMenu.tsx:83-84`
- **恢复默认布局** [button] → 把当前工作台的布局恢复为默认预设 → 面板位置/显隐恢复默认；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectLayoutMenu.tsx:85`
- **默认 / 预设（布局缩略图）** [button] → 点击套用该布局预设 → 页面面板重排，当前预设高亮；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectLayoutMenu.tsx:87`
- **编辑布局** [button] → 进入布局编辑模式，可拖面板边缘/交换位置、显隐面板 → 出现布局编辑浮层与“完成”；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectLayoutMenu.tsx:88`
- **保存当前布局** [button] → 命名并保存当前布局 → 布局出现在“已保存布局”下；失败/禁用：达到上限时按钮禁用；重名提示 layout.nameTaken `packages/openfilm/studio/ui/src/components/ProjectLayoutMenu.tsx:89-90`
- **导入布局 / 导出布局** [button] → 从 JSON 导入布局，或把已保存布局导出为 JSON → 导入后布局出现在列表；导出触发下载；失败/禁用：导入文件无效时提示 `packages/openfilm/studio/ui/src/components/ProjectLayoutMenu.tsx:94`
- **版本历史** [button] → 打开项目版本历史窗口，可查看/恢复保存的版本 → 版本历史窗口出现；失败/禁用：读取失败 toast 提示 `packages/openfilm/studio/ui/src/shell/top-bar.tsx:156-158`
- **导出** [button] → 打开导出中心；影片为空或预览出错时只提示 → ExportCenter 对话框打开，或 toast 说明不能导出；失败/禁用：previewError 时提示 project.filmCannotExport；总时长为 0 时提示 filmNotReady `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5226-5246`
- **编辑器（工作台切换）**（Alt/⌥+1…9；⌘E） [button] → 打开工作台菜单，选一个切换；⌥数字直接切，⌘E 回到上一个或下一个 → 页面切换到该工作台，按钮显示其名称；失败/禁用：布局编辑中按钮禁用；打字或对话框打开时快捷键不触发 `packages/openfilm/studio/ui/src/components/ModeSwitcher.tsx:42-77`
- **剪辑 / 画布（单键切换）**（⌘E） [button] → 在剪辑与画布之间切换 → 画布出现/隐藏，按钮文案在“画布/剪辑”之间变化；失败/禁用：布局编辑中禁用 `packages/openfilm/studio/ui/src/shell/top-bar.tsx:164-168`
- **桌面版（下载）** [button] → 打开桌面版介绍对话框，按系统下载或跳转 → 对话框出现；点下载打开外部链接；失败/禁用：无 `packages/openfilm/studio/ui/src/shell/top-bar.tsx:144-150`
- **检查更新 / 重启并更新** [button] → 检查/下载更新；就绪时重启并安装 → 显示下载进度；就绪后按钮变为重启；失败/禁用：下载/安装失败显示 update.* 文案 `packages/openfilm/studio/ui/src/components/UpdateButton.tsx:36`

### OF-MEDIA 素材库 / 媒体池

进入：编辑器左侧/悬浮素材面板；画布的资源库；素材抽屉的“素材”分类

- **后退 / 前进 / 上一级** [button] → 在浏览历史或文件夹层级中移动 → 列表与面包屑更新；选中与搜索被清空；失败/禁用：不可用时禁用 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1129-1131`
- **文件夹路径（面包屑）** [button] → 点击回到某级文件夹；也可把文件拖到任一级 → 列表切到该层；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1132-1134`
- **新建文件夹** [button] → 在当前文件夹新建子文件夹 → 列表出现新文件夹并进入行内命名；失败/禁用：失败提示 assets.newFolderFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1138`
- **导入媒体 / 上传** [button] → 有原生对话框时打开“导入文件/链接文件/链接文件夹”菜单；否则直接选文件 → 文件复制或链接进当前文件夹；进度显示在行内；失败/禁用：不可读媒体提示 assets.unreadable；上传失败提示 assets.uploadFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1140`
- **连接文件夹** [button] → 连接 NAS/网络磁盘里的共享文件夹 → 该位置出现在素材库；失败/禁用：无系统对话框时提示 media.noDialog `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1141`
- **显示（筛选）** [button] → 弹出筛选菜单：全部/视频/图片/音频/页面/其他，带数量 → 列表只显示该类型；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1144`
- **排序** [button] → 按名称/添加时间/时长/类型排序 → 列表顺序改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1145`
- **更多** [menu-item] → 打开综合菜单：粘贴、排序、筛选、新建文件夹、导入/链接等 → 菜单打开；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1147`
- **搜索媒体** [input] → 按文件名过滤当前文件夹 → 列表实时过滤；无结果显示 media.noMatch；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1148`
- **素材库 / 回到项目素材（作用域切换）** [toggle] → 在“本项目的素材”和“我的素材库”之间切换 → 面板内容切到对应作用域；标题显示返回；失败/禁用：素材库未就绪时保持项目素材 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1189`
- **网格显示 / 列表显示** [toggle] → 切换网格或列表视图 → 视图布局改变并记住；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1194-1196`
- **空文件夹 · 导入媒体** [button] → 打开文件选择并导入 → 文件进入该文件夹；失败/禁用：同导入媒体 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1284-1286`
- **加载更多** [button] → 再渲染 160 项 → 列表追加一页；失败/禁用：无 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1362`
- **文件（单击）** [button] → 选中文件；工作台会把它在预览/检查器中打开（画布上只在手） → 选中高亮；预览面板显示该文件；失败/禁用：文件不可预览时显示 media.cannotPreview `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1493`
- **文件（双击 / Enter）**（Enter） [button] → 把文件加到影片播放头处（页面/声音/图片/视频按类型插入） → 时间线新增片段；失败/禁用：不能放的素材提示 timeline.dropNotClip `packages/openfilm/studio/ui/src/components/MediaPool.tsx:1102-1105`
- **文件右键菜单** [context-item] → 打开文件菜单：显示原文件、复制路径、重新链接、复制到项目、移动、保存到素材库、引用、提取音频、设为封面、重命名、删除 → 菜单打开，命令作用于该文件；失败/禁用：只读/链接/缺失文件按情况禁用或替换为“移除链接” `packages/openfilm/studio/ui/src/components/MediaPool.tsx:723-794`
- **重命名** [menu-item] → 行内改名；保留同类扩展名 → 文件名与引用更新；失败/禁用：重名提示 assets.renameTaken；改扩展名提示 assets.renameKind；失败提示 renameFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:792`
- **删除** [menu-item] → 确认后把文件移到系统回收站；使用它的时间线片段一并移除 → 文件消失，相关片段被移除；失败/禁用：确认框说明会连带删除的片段数量；失败提示 assets.deleteFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:794`
- **提取音频为新文件** [menu-item] → 把视频音轨提取成项目里的新音频文件 → 媒体池出现音频文件；失败/禁用：失败提示 assets.extractAudioFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:786-788`
- **设为项目封面** [menu-item] → 把该图片设为项目卡片封面 → 项目封面与卡片刷新；失败/禁用：失败提示 projects.coverFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:789`
- **显示原文件 / 重新链接 / 复制到项目** [menu-item] → 打开原文件位置；重新指定文件位置；把链接文件复制进项目 → 链接状态/文件位置更新；失败/禁用：无法链接提示 media.relinkFailed；复制失败提示 media.collectFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:746-748`
- **移动到…** [menu-item] → 选择目标文件夹并移动文件 → 文件出现在目标文件夹；失败/禁用：目标有同名文件时提示 media.moveTaken；移动失败提示 moveFailed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:757`
- **保存到素材库** [menu-item] → 把文件复制到“我的”素材库的某个文件夹 → 素材库出现副本；toast 说已保存；失败/禁用：失败提示 saved.failed `packages/openfilm/studio/ui/src/components/MediaPool.tsx:780`
- **引用（给 Agent）** [menu-item] → 把该文件作为引用放进 Agent 对话输入框 → 对话出现文件引用 pill；失败/禁用：素材库外部文件先取回项目，失败时 toast `packages/openfilm/studio/ui/src/components/MediaPool.tsx:772-778`
- **复制路径** [menu-item] → 把项目内相对路径写入剪贴板 → 剪贴板更新；失败/禁用：剪贴板不可用时静默失败 `packages/openfilm/studio/ui/src/components/MediaPool.tsx:724`

### OF-TIMELINE 时间线

进入：编辑器底部时间轴；剪辑/动画视图；画布“送到剪辑”后

- **剪辑 / 动画（视图）** [toggle] → 在剪辑视图（片段/剪切/转场）与动画视图（图层/关键帧/缓动）之间切换 → 时间线轨道与检查器切换到对应视图；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:5016-5041`
- **选择 / 分割（模式）**（A 或 V（选择）；B（分割）） [toggle] → 切换指针工具：选择/拖动，或刀刃分割 → 指针形状与点击行为改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:5044-5078`
- **撤销**（⌘/Ctrl+Z） [button] → 回退上一步影片编辑 → 影片与时间线回到上一步；失败/禁用：无可撤销时按钮禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4268-4275`
- **重做**（⌘/Ctrl+Shift+Z） [button] → 重放上一步被撤销的编辑 → 影片回到下一步；失败/禁用：无可重做时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4276-4283`
- **编辑历史** [button] → 打开操作历史，可回滚到某一步 → 弹出历史面板；选中步骤后影片回滚；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4285-4287`
- **添加标记**（M） [button] → 在播放头处加一个标记；再点可命名/移动 → 标尺上出现标记，可作为吸附点；失败/禁用：无长度时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4291-4294`
- **分割**（⌘/Ctrl+B） [button] → 在播放头处分割所选片段 → 片段一分为二，可分别修剪；失败/禁用：播放头不在片段上时菜单项禁用并说明；分割失败提示 splitFail `packages/openfilm/studio/ui/src/components/Timeline.tsx:4308-4318`
- **复合片段（面包屑返回）** [button] → 返回上一层影片 → 时间线回到外层；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4321-4328`
- **吸附**（N） [toggle] → 拖动时吸附到片段边缘、播放头和标记 → 开关状态改变并记住；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4367-4373`
- **主轨磁吸**（P / Shift+N） [toggle] → 主轨片段自动首尾相接，不留空隙 → 后续编辑按磁吸规则移动片段；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4374-4379`
- **联动**（Shift+`） [toggle] → 字幕/画中画/声音跟随主轨片段一起移动、删除 → 关联编辑行为改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4380-4385`
- **缩小 / 缩放滑块 / 放大**（- / +；⌘0 复位；Shift+Z 适应） [button] → 改变时间线缩放；按钮到极限时禁用 → 时间线横向比例改变；失败/禁用：无轨道/跨度时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4389-4418`
- **右键片段 · 在播放头处分割**（⌘/Ctrl+B） [context-item] → 在该位置分割 → 片段分成两段；失败/禁用：播放头不在片段上时禁用并提示 menuSplitOutside `packages/openfilm/studio/ui/src/components/Timeline.tsx:4010-4020`
- **波纹裁剪开头 / 结尾到播放头**（Q / W） [context-item] → 从开头裁到播放头（或从播放头裁到结尾），后续片段补上 → 片段缩短，后续内容前移；失败/禁用：轨道锁定/播放头不在片段上时禁用并提示 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4023-4041`
- **补齐缝隙** [context-item] → 把每个间隙补到下一个片段 → 片段按顺序延长/首尾相接；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4043-4050`
- **变速（拖动边缘）**（⌘/Ctrl+R） [toggle] → 开启后片段边缘拖动改为变速而非裁剪 → 片段时长/速度改变；再点关闭；失败/禁用：不可变速的片段禁用并提示 speedNone `packages/openfilm/studio/ui/src/components/Timeline.tsx:4052-4058`
- **关联 / 取消关联** [context-item] → 把所选片段关联为一起移动/删除，或拆开 → 片段链接关系改变；失败/禁用：轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4060-4076`
- **新建复合片段 / 解除复合片段**（Alt+G / Alt+Shift+G） [context-item] → 把多段合成为一个可进入的复合片段，或把复合片段拆开 → 时间线出现复合片段（可双击进入），或恢复为普通片段；失败/禁用：轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4078-4091`
- **分离音频**（Ctrl+Shift+S） [context-item] → 把视频音轨分离到独立音频片段 → 出现音频片段，可与画面分开编辑；失败/禁用：无声音/轨道锁定时禁用并提示；失败提示 detachFail `packages/openfilm/studio/ui/src/components/Timeline.tsx:4093-4103`
- **禁用素材 / 启用素材**（Shift+E） [context-item] → 禁用后片段不显示不发声，保留在时间线 → 片段变暗/恢复；失败/禁用：轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4104-4113`
- **静音 / 取消静音** [context-item] → 把片段 volume 设为 0 或恢复原值 → 片段静音状态改变；失败/禁用：轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4114-4124`
- **淡入 / 淡出** [context-item] → 在片段开头/结尾添加默认长度的淡入/淡出转场 → 切点出现转场标记，可在检查器改时长/移除；失败/禁用：轨道锁定时菜单项不出现 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4126-4138`
- **重新链接媒体** [context-item] → 从同名候选中选一个，或“选择文件…”重新指定 → 片段恢复播放；缩略图/波形重取；失败/禁用：候选为空时只能选文件；失败提示 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4140-4152`
- **复制 / 粘贴 / 创建副本**（⌘/Ctrl+C / ⌘/Ctrl+V / ⌘/Ctrl+D） [context-item] → 复制所选片段；在目标轨道/播放头粘贴；创建偏移副本 → 时间线新增片段；失败/禁用：没有复制内容时提示 menuPasteEmpty；轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:4153-4182`
- **导出此片段** [context-item] → 打开只导出该片段的导出中心 → ExportCenter 以该片段为焦点；失败/禁用：片段没有 id 时禁用并提示 menuExportNoId `packages/openfilm/studio/ui/src/components/Timeline.tsx:4184-4194`
- **删除 / 波纹删除**（Backspace/Delete；Shift+Backspace/Delete） [context-item] → 删除片段；或波纹删除并合拢后面的内容 → 片段消失；波纹删除时后续前移；失败/禁用：轨道锁定时禁用；失败提示 removeFail `packages/openfilm/studio/ui/src/components/Timeline.tsx:4195-4200`
- **空白轨道右键 · 在这里加一条字幕** [context-item] → 在该时间点新建一条字幕（随后在检查器输入文字） → 字幕片段出现在时间线，检查器选中它；失败/禁用：轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:3958-3964`
- **空白轨道右键 · 粘贴 / 合拢间隙 / 批量闭合**（⌘/Ctrl+V） [context-item] → 在该轨道/播放头处粘贴；合拢这个间隙或该轨道所有间隙 → 片段插入或前移；失败/禁用：无剪贴板时粘贴禁用；轨道锁定时禁用 `packages/openfilm/studio/ui/src/components/Timeline.tsx:3965-3997`
- **轨道头右键 · 整理轨道** [context-item] → 合并没有重叠的轨道 → 轨道数量减少，片段位置不变；失败/禁用：没有可合并轨道时菜单项不出现 `packages/openfilm/studio/ui/src/components/Timeline.tsx:2668-2685`
- **标尺右键 · 播放区间 / 清除区间**（Shift+Space 播放区间；X 清除） [context-item] → 播放标记区间，或清除它 → 播放头跳到区间开头播放，或区间标记消失；失败/禁用：无 `packages/openfilm/studio/ui/src/components/Timeline.tsx:2069-2080`
- **拖动轨道头重排轨道** [button] → 按住轨道头上下拖动，改变 film.html 的轨道顺序 → 轨道顺序写入，展开行随之移动；失败/禁用：无编辑权限时不动作 `packages/openfilm/studio/ui/src/components/Timeline.tsx:2748-2758`
- **时间线键盘：逐帧/逐秒、入出点、删除**（←/→ 帧；Shift+←/→ 秒；Home/End；I/O；Space；Backspace） [shortcut] → 移动播放头、标记区间、播放、删除所选 → 播放头/区间/片段按按键改变；失败/禁用：输入框聚焦时不触发 `packages/openfilm/studio/ui/src/components/Timeline.tsx:2702-2720`

### OF-INSPECTOR 检查器（属性面板）

进入：点选时间线片段；点选画面中的文字/图片/形状；点媒体文件的属性页

- **属性分类（文本/花字/动画/属性/调节/效果/声音/高级/信息）**（←/→ 在标签间移动） [tab] → 切换分类；滚动到顶部并记住该对象类型的上次分类 → 只显示该分类下的控件；失败/禁用：无分类时不显示标签栏 `packages/openfilm/studio/ui/src/components/InspectorWorkspace.tsx:92-108`
- **隐藏检查器（×）** [button] → 关闭检查器面板；影片属性回到预览顶部按钮可再打开 → 检查器消失，预览变宽；失败/禁用：无 `packages/openfilm/studio/ui/src/components/InspectorPanel.tsx:42-44`
- **轨道已锁定（只读提示）** [toggle] → 显示锁定提示；属性控件被 fieldset 禁用，只能导航 → 控件不可改；失败/禁用：需先在时间线解锁轨道 `packages/openfilm/studio/ui/src/components/InspectorWorkspace.tsx:110`
- **应用于（作用范围）** [input] → 选择“此副本”“全部 N 个副本”或“所有同类” → 后续样式修改作用于该范围；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:909-920`
- **对齐（左/水平居中/右/顶/垂直居中/底）** [button] → 把所选图层按边缘或中心对齐 → 图层位置写入 film.html；失败/禁用：单图层时不可用 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:588-620`
- **等比缩放 / 自由缩放** [toggle] → 锁定/解锁宽高比例 → 拖动或输入尺寸时按比例变化；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:628-645`
- **重置位置** [button] → 把图层位置偏移归零 → 图层回到默认位置；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:971-980`
- **X / Y / 宽 / 高 / 旋转 / 缩放** [input] → 输入数值或拖动字段调整；带关键帧的属性会写关键帧 → 画面与 film.html 更新；失败/禁用：锁定轨道时禁用 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:988-1053`
- **做动画（关键帧）** [button] → 把该图层切到动画视图并展开关键帧 → 时间线切到动画视图，检查器显示 Motion 面板；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2472`
- **重置变换** [button] → 把 box 写回初始变换 → 位置/缩放/旋转恢复；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2477`
- **时间单位（时间/帧）** [toggle] → 在秒与帧之间切换显示单位 → 入点/时长字段按单位显示；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:1723-1737`
- **速度（滑块）**（⌘/Ctrl+R） [input] → 调整片段播放速度；主轨上受后一个片段限制 → 片段时长变化，画面按新速度播放；失败/禁用：过慢会提示 speedLimit/speedTooSlow；不可变速时提示 speedNone `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:1885-1912`
- **恢复为 1×**（双击滑块） [button] → 把速度归 1 → 片段恢复原速；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:1885`
- **音量（dB）** [input] → 调整增益；写入片段 volume → 播放音量改变；失败/禁用：无声音的片段没有该控件 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2084-2102`
- **取消静音（恢复音量）** [button] → 把 volume 恢复默认（0 dB） → 片段重新发声；失败/禁用：无 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2099-2102`
- **淡入 / 淡出（秒）** [input] → 输入淡入/淡出时长，写入转场 → 切点转场长度改变；失败/禁用：超过最长可用时长时被限制 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2361-2365`
- **移除转场** [button] → 删除该转场 → 切点恢复硬切；失败/禁用：失败由 toast 说明 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2394-2399`
- **撤销此修改（页面内的修改）** [button] → 去掉这一条覆盖，恢复页面原样 → 该条修改从列表消失，画面更新；失败/禁用：修改已不在页面中时标记 pageChangeLost `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:2152-2165`
- **替换素材 / 替换图片** [button] → 从项目素材或本机文件里选一个替换当前素材 → 片段保留时长/入点，换用新文件；失败/禁用：不可替换时菜单项禁用 `packages/openfilm/studio/ui/src/components/FilmInspector.tsx:1628-1647`

### OF-CAPTIONS 字幕（生成、编辑与样式）

进入：素材抽屉 → 字幕；时间线字幕轨右键；检查器 → 字幕

- **字幕（素材抽屉分类）** [tab] → 打开字幕分类；左栏在智能识别/导入字幕/手动添加之间选来源 → 右侧显示字幕生成或手动添加面板；失败/禁用：没有字幕能力的工作台不显示该分类 `packages/openfilm/studio/ui/src/components/library/LibraryDrawer.tsx:864`
- **智能识别（从语音）** [tab] → 显示说话片段：已有文字稿的直接使用，没有的勾选后转写 → 时间线上说话片段被点亮供选择；失败/禁用：影片里没有人声时提示 captionsNoSpeech `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:71-145`
- **导入字幕** [tab] → 选择或拖入 SRT/WebVTT 文件 → 文件名显示，可勾选原文字幕/翻译后生成；失败/禁用：非 .srt/.vtt 文件不被接受 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:146-160`
- **手动添加** [tab] → 显示“新建字幕轨”和“在播放头处加一条字幕” → 可创建空字幕轨/单条字幕；失败/禁用：无 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:190-207`
- **勾选要转写的片段** [toggle] → 把该片段加入本次转写 → 片段打勾，时间线上对应片段点亮；失败/禁用：无转写服务时提示并提供去设置连接 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:126-141`
- **新建字幕轨** [button] → 新建一条空字幕轨，并在播放头放一条可编辑字幕 → 时间线出现新字幕轨；检查器打开字幕；失败/禁用：失败时按钮恢复可用 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:195-199`
- **在播放头处手动添加一条字幕** [button] → 在当前播放头加一条字幕 → 时间线与检查器出现该字幕；失败/禁用：生成/新建进行中禁用 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:201-204`
- **原文字幕（勾选）** [toggle] → 决定是否生成原文字幕轨；已有语音字幕轨时在其上更新 → 按钮计划文案更新；失败/禁用：原文字幕和翻译都不勾时生成按钮禁用 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:163-171`
- **翻译成（语言）** [toggle] → 勾选翻译并选择目标语言；会另建一条同时间的新字幕轨 → 出现语言选择器与计划说明；失败/禁用：没有翻译服务时提示连接 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:166-170`
- **生成字幕** [button] → 转写/读取并写入字幕轨（可同时写翻译轨） → 时间线出现字幕轨；toast/计划说明结果；失败/禁用：生成中显示“正在识别字幕…”；失败提示 timeline.subtitlesFailed；无转写服务提示连接 `packages/openfilm/studio/ui/src/components/library/CaptionsPane.tsx:178-184`
- **字幕 / 文本 / 动画（检查器标签）** [tab] → 在字幕行列表、文本样式、动画之间切换 → 检查器显示对应页；失败/禁用：未选中字幕时显示“在字幕轨上选中字幕…”提示 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:82-86`
- **样式、排列、花字应用到全部字幕** [toggle] → 开启后修改写到整条字幕轨（::cue），并清掉各条自己的覆盖 → 全部字幕同步改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:168-173`
- **恢复为轨道样式** [button] → 清除所选字幕的单独样式，跟随轨道 → 所选字幕样式回到轨道值；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:174-182`
- **字幕文字（textarea）** [input] → 编辑该条字幕文字；失焦写入 VTT → 时间线/画面字幕更新；失败/禁用：多选时输入框禁用并显示“已选 N 条” `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:194-197`
- **加粗 / 下划线 / 斜体** [toggle] → 切换对应样式变量 → 所选范围字幕立即改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:204-208`
- **字号 / 字间距 / 行间距 / 描边 / 阴影** [input] → 调整字幕外观；写到样式变量或 WebVTT 的 ::cue → 画面字幕即时更新；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:202-242`
- **对齐（左/中/右）** [toggle] → 设置字幕 cue 的 align（start/center/end） → 字幕在画面中的水平对齐改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:223-225`
- **位置（顶部/中间/底部）与高度** [toggle] → 把字幕放到画面 12%/55%/90%，或用高度滑块自由定位 → cue 的 line 设置改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:243-247`
- **预设样式 / 保存样式** [button] → 套用预设字幕样式；或把当前样式存为预设 → 字幕样式改变；预设出现在列表；失败/禁用：保存失败由预设组件提示 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:250-254`
- **搜索字幕行** [input] → 按文字过滤行 → 列表只显示匹配行；失败/禁用：无匹配提示 captionTrack.searchNone `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:340-345`
- **按字幕剪掉（剪刀）** [toggle] → 进入剪除模式：勾选字幕行，把对应时间段从影片中剪掉（画面+声音） → 时间线出现剪除预览，确认后影片缩短；失败/禁用：无法剪除时显示原因 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:346-355`
- **字幕行号（跳到该条）** [button] → 把播放头跳到该字幕开始并选中它 → 画面跳到该句，行高亮；失败/禁用：无 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:383-385`
- **在这一条后添加 / 删除这一条** [button] → 在该条结束后加一条空字幕，或删除该条 → VTT 更新，列表刷新；失败/禁用：添加失败显示原因；删除立即生效 `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:388-392`
- **翻译字幕** [button] → 选择目标语言，生成一条同时间的新字幕轨 → 新字幕轨出现；原字幕保留；失败/禁用：无翻译服务时提示去设置连接；失败提示 subtitleTranslateFailed `packages/openfilm/studio/ui/src/components/CaptionInspector.tsx:398-445`

### OF-EXPORT 导出中心与导出队列

进入：顶栏上传图标；时间线片段右键“导出此片段”；导出队列托盘

- **视频文件** [tab] → 选择视频导出：编码、画幅、分辨率、画质/码率/大小目标 → 右侧显示视频设置与摘要；失败/禁用：无 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:73-82`
- **剪辑工程** [tab] → 导出为剪映/CapCut 草稿，或 Premiere/Resolve/Final Cut 可导入的 XML → 右侧显示 NLE 设置；失败/禁用：目标应用不可用时相应选项禁用 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:75`
- **透明素材** [tab] → 导出带 Alpha 的整片或单个元素（ProRes 4444/VP9/PNG 等） → 右侧显示 Alpha 设置；失败/禁用：没有可导出的 MG 元素时提示 alphaNoBlocks `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:76`
- **GIF** [tab] → 导出循环 GIF，可限制范围/尺寸/烧录字幕 → 右侧显示 GIF 设置；失败/禁用：无 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:77`
- **音频** [tab] → 导出混音或人声/音乐/音效分轨 → 右侧显示音频格式与响度设置；失败/禁用：无 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:78`
- **字幕** [tab] → 导出 SRT/WebVTT/文字稿 → 右侧显示字幕格式与条数；失败/禁用：没有字幕时说明 captionCount `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:79`
- **图片** [tab] → 导出影片中的画面为图片/ZIP/PDF/PPTX → 右侧显示取帧与输出格式；失败/禁用：没有帧可选时说明 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:80`
- **项目** [tab] → 把整个项目导出为 zip 或文件夹（成片/页面/素材可选） → 右侧显示项目内容开关；失败/禁用：无 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:81`
- **封面（勾选导出）** [toggle] → 勾选要一起导出的封面尺寸 → 封面加入导出文件列表；失败/禁用：无封面时提示 covers.exportNone `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:727-746`
- **编码（H.264/HEVC/VP9/ProRes…）** [toggle] → 选择编码；不可用的编码按本机 ffmpeg 能力禁用 → 摘要与预计大小更新；失败/禁用：本机无法生成时提示 notOnThisComputer `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:800-812`
- **画幅 / 分辨率 / 帧率** [input] → 选择原始/横屏/竖屏/信息流、分辨率与帧率 → 导出尺寸与摘要更新；失败/禁用：无 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:814-843`
- **烧录字幕** [toggle] → 把字幕直接画进画面 → 导出结果含字幕；失败/禁用：已有字幕轨时改为说明 captionTracksDrawn `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:888-891`
- **保存位置（文件夹）** [button] → 打开文件夹选择器；选中后显示路径，也可点路径手动编辑 → 导出目录改变并记住；失败/禁用：不可写时导出按钮禁用/失败提示 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:1303-1315`
- **文件名**（Enter 开始导出） [input] → 输入导出文件名（默认项目名） → 摘要/输出名更新；失败/禁用：为空时使用项目名 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:1317-1331`
- **导出 / 导出 N 项** [button] → 把导出任务排队；对话框立即关闭，队列托盘跟随进度 → 导出任务进入队列；项目名/导出状态出现在标签页；失败/禁用：空内容、缺文件、目标不可写、时长为 0 时禁用并在底部说明原因；失败进入导出托盘 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:1355-1363`
- **关闭导出中心**（Escape） [button] → 关闭对话框（不会取消已排队任务） → 回到编辑器；失败/禁用：working 时按钮禁用；点击背景也不能关 `packages/openfilm/studio/ui/src/components/export/ExportCenter.tsx:714-722`
- **导出队列（托盘）** [button] → 展开导出队列，查看进度/结果 → 托盘面板打开；失败/禁用：无任务时不显示 `packages/openfilm/studio/ui/src/components/export/ExportTray.tsx:151-159`
- **打开 / 在文件管理器中显示 / 取消** [button] → 打开导出文件、显示所在文件夹，或取消仍在进行的导出 → 文件打开/定位，或任务标记为已取消；失败/禁用：文件被移动/删除时提示 exportTray.fileGone `packages/openfilm/studio/ui/src/components/export/ExportTray.tsx:184-204`
- **关闭队列** [button] → 收起并记住这些任务已看过 → 托盘关闭；新任务会再次出现；失败/禁用：无 `packages/openfilm/studio/ui/src/components/export/ExportTray.tsx:167-168`

## U2 选片段 → 调色 → 对比原片 → 导出

- OF-TIMELINE 时间线（交互见上文）

### OF-COLOR 调色工作台

进入：顶栏工作台切换到调色；剪辑中右键调色/检查器颜色操作进入；空间键 ⌥数字切换

- **镜头（镜头条）**（Enter/Space（聚焦时）） [button] → 点选一个镜头；Shift/Cmd/Ctrl 多选 → 该镜头成为当前调色对象，示波器/画面/堆栈更新；失败/禁用：没有可调色镜头时显示“没有可调色的镜头” `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:486-494`
- **调色层（素材/共用/此镜头/滤镜/输出）**（Enter（聚焦时）） [button] → 选择要修改的那一层（素材输入、共用层、自身、滤镜/LUT、输出） → 右侧控件作用于该层；失败/禁用：输出层不可编辑；页面/图片没有输入层 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:540-620`
- **只给这个片段 / 从片段移除** [button] → 把共用层拆成该镜头自己的层（detach），或把该层从镜头移除 → 堆栈与调色链改变，其他镜头不受影响；失败/禁用：文件层不可拆时只显示移除 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:598-599`
- **共用层（添加）** [button] → 创建一层供选中的多个镜头共用：改一次，它们一起变 → 堆栈新增共用层，链接到这些镜头；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:618`
- **风格（滤镜）** [button] → 打开风格库，给镜头加/换滤镜 → 层变为滤镜层，可在风格页调强度；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:619`
- **导入 LUT** [button] → 从本机导入 .cube/.ctf/.clf 并加到调色链 → 堆栈出现 LUT 层；失败/禁用：格式不支持/解析失败时提示 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:620`
- **基础 / 色轮 / 曲线 / 色相 / 风格（工具标签）** [tab] → 切换调色工具面 → 中间区域显示对应工具；不可用的标签禁用；失败/禁用：LUT/滤镜层只可用风格；全页面/图片的色相标签禁用 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:769-775`
- **色温 / 色调 / 曝光 / 对比 / 高光 / 阴影 / 饱和（滑块）** [input] → 拖动滑块调整；拖动时预览，松手写入一步撤销 → 画面与示波器实时变化，调色文件写入；失败/禁用：LUT/滤镜层不显示这些滑块 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:663-706`
- **取白平衡（吸管）** [toggle] → 进入取色模式，在画面上点中性灰/白点自动校正 → 色温/色调更新，按钮退出取色；失败/禁用：页面/图片或 LUT 层不可用 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:780-786`
- **重置当前标签** [button] → 把该标签的调节归零（基础/色轮/曲线/色相/风格） → 该层对应数值恢复默认；失败/禁用：没有改动时不显示 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:787-791`
- **自动平衡** [button] → 自动做白平衡与曝光（灰的变灰，中间调到常用亮度） → 镜头调色更新，生成一步可撤销操作；失败/禁用：多选或忙碌时禁用 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:724-726`
- **匹配到…** [button] → 进入匹配模式，点另一个镜头把颜色匹配过去 → 当前镜头调色改为目标镜头的样子；失败/禁用：镜头不足/多选/忙碌时禁用 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:727-728`
- **复制到…** [button] → 进入复制模式，点其他镜头把这个调色复制过去；可选所有视频片段 → 目标镜头调色更新；失败/禁用：镜头不足/多选/忙碌时禁用 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:729`
- **重置（这个镜头）** [button] → 去掉这个镜头的调色（保留素材类型） → 画面恢复未调色；失败/禁用：忙碌时禁用 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:730`
- **导出 LUT（.cube）** [button] → 把当前调色导出为 .cube 文件 → 文件生成并提示导出位置；失败/禁用：无调色链或全为页面/图片时禁用并说明 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:731`
- **发给 Agent（⌘L）**（⌘/Ctrl+L） [button] → 把选中的调色文件作为引用发给 Agent → 对话出现调色文件引用；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:732`
- **示波器类型（波形/分量/直方图）** [toggle] → 切换波形、分量或直方图；矢量示波器固定显示 → 示波器重绘；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:524-537`
- **回到剪辑**（⌘E） [button] → 离开调色工作台，回到剪辑 → 页面切回剪辑；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/color/ColorDesk.tsx:547-556`

### OF-VIEWER 预览舞台 / 播放

进入：编辑器中央预览；剪辑/调色/放映工作台

- **播放 / 暂停**（Space） [button] → 开始/暂停播放（或按住 J/K/L 穿梭） → 播放头与画面走动；按钮图标切换；失败/禁用：无长度时禁用（aria-disabled） `packages/openfilm/studio/ui/src/components/ViewerBar.tsx:60-72`
- **播放设置（循环/速度）** [button] → 打开播放设置浮层：循环开关与速度分段 → 浮层出现；非默认值（循环/1.5×）直接显示在按钮上；失败/禁用：无长度时禁用 `packages/openfilm/studio/ui/src/components/PlaybackMenu.tsx:68-81`
- **循环播放 / 循环播放范围**（Shift+L） [toggle] → 开启/关闭循环；有标记区间时循环该区间，否则整片 → 开关打开，按钮显示循环图标；失败/禁用：无 `packages/openfilm/studio/ui/src/components/PlaybackMenu.tsx:85-94`
- **播放速度（分段）** [toggle] → 选择 PLAYBACK_SPEEDS 中的速度 → 播放速度改变，按钮显示倍率；失败/禁用：无 `packages/openfilm/studio/ui/src/components/PlaybackMenu.tsx:120-136`
- **全屏**（`） [button] → 进入全屏预览 → 全屏播放器与 FilmFullscreenBar 出现；失败/禁用：无长度时禁用 `packages/openfilm/studio/ui/src/components/ViewerBar.tsx:78-80`
- **全屏播放条：播放/进度/音量/速度/退出**（Escape 退出） [button] → 播放暂停、拖动进度、调音量/静音、改速度、退出全屏 → 播放器状态同步回编辑器；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5492-5508`
- **画面缩放** [button] → 打开缩放控制：适应窗口/百分比 → 预览缩放改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5553`
- **调色对比：已调色 / 分屏 / 原片**（Shift+D（原片）） [toggle] → 在整段调色、分屏对比、未调色原片之间切换 → 画面与舞台分割线按选择改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5538-5551`
- **未调色（按住查看原片）**（Shift+D） [button] → 点按钮或按 Shift+D 回到调色画面 → ungraded 关闭；失败/禁用：无 `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5473-5477`
- **把素材拖到画面** [input] → 按放置位置把素材加到影片/替换画面（页面元素可替换） → 时间线新增/替换片段；预览刷新；失败/禁用：不支持的类型提示不能用 `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5369-5376`
- **找回缺失素材** [button] → 选择缺失素材现在所在文件夹并重连 → 找回的文件恢复播放；toast 报告找回数量；失败/禁用：没有找到时提示 media.reconnectNone；部分找回提示 reconnectedSome `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5396-5400`
- **恢复 / 不恢复被撤销的编辑** [button] → “恢复”重新应用这些编辑；“不恢复”把它们留在撤销状态 → 横幅消失，影片/页面更新；失败/禁用：恢复失败由编辑层 toast `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5354-5366`
- **舞台元素（点选/拖动/缩放/双击改字）**（方向键微调（聚焦时）） [button] → 点选图层；拖动移动；拖角缩放/旋转；双击文字就地编辑；右键打开舞台菜单 → 检查器显示该图层；改动写入 film.html；失败/禁用：锁定图层不可改；失败由检查器 toast `packages/openfilm/studio/ui/src/components/ProjectView.tsx:5433-5469`

- OF-EXPORT 导出中心与导出队列（交互见上文）

## U3 放映 → 指时刻/选段/圈画面 → 在 Agent 对话里说要改什么

### OF-SCREENING 放映室（看片与指认）

进入：顶栏工作台切换到放映；⌥数字切换到 screening；Community/技能里打开

- **播放 / 暂停**（Space 或 K） [button] → 播放/暂停；画面或空格也可切换 → 播放头与预览走动；失败/禁用：空片时整条控制区变暗且不可点 `packages/openfilm/studio/ui/src/plugins/screening/index.tsx:386-388`
- **音量 / 静音** [input] → 调整音量或切换静音 → 播放声音改变；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/index.tsx:389-391`
- **播放速度**（S） [button] → 打开速度菜单，选择 1×/1.5×/2×（或更多） → 播放速度改变，按钮显示倍率；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/Controls.tsx:44-58`
- **全屏 / 退出全屏**（F） [button] → 进入/退出放映全屏 → 放映室铺满窗口；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/index.tsx:396-397`
- **缩略图条（点击/拖动）** [input] → 点击定位到该时刻；拖动沿影片连续预览；滚轮/捏合缩放；按 0 回到全片 → 播放头与画面跟随；拖动结束定位；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/Scrubber.tsx:247-250`
- **标记栏（点击指这一刻）**（M） [input] → 在标记栏点击，把该时刻作为引用放进对话 → 标记栏出现编号标记；对话增加该时刻引用；失败/禁用：未连接对话时只提示/不可用 `packages/openfilm/studio/ui/src/plugins/screening/Scrubber.tsx:218-230`
- **标记栏（拖动选一段）** [input] → 拖出一段区间作为引用；画面跟随 → 出现该段标记；对话增加区间引用；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/Scrubber.tsx:187-230`
- **画面（拖动圈选）** [input] → 拖出一个框，圈出要改的画面区域；松手后作为区域引用 → 画面出现编号框；对话增加区域引用；失败/禁用：框小于 REGION_MIN_PX 时不算一次圈选 `packages/openfilm/studio/ui/src/plugins/screening/Stage.tsx:51-69`
- **跳到标记** [button] → 把播放头跳到该标记 → 画面定位到该时刻；失败/禁用：标记已删除时不可用 `packages/openfilm/studio/ui/src/plugins/screening/Scrubber.tsx:330`
- **去掉标记** [button] → 删除该引用标记（对话里的引用一并移除） → 标记消失；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/Scrubber.tsx:337`
- **工作台帮助 / 快捷键表**（?） [shortcut] → 由 Studio 的 ? 帮助系统渲染放映室的用法与按键（放映室内没有独立按钮） → 帮助面板出现；失败/禁用：无 `packages/openfilm/studio/ui/src/plugins/screening/index.tsx:320-335`

### OF-AGENT Agent 对话（桌面版）

进入：桌面版右侧/底部对话；视图菜单“显示对话” CmdOrCtrl+Shift+L；顶栏项目卡片旁的 Agent 活动

- **添加（+）** [button] → 打开添加菜单：文件或图片、文件夹、技能、引用 → 菜单出现；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1086-1102`
- **添加文件或图片** [menu-item] → 打开系统文件选择器，把附件加入本条消息 → 输入框出现附件 pill；失败/禁用：超出类型/大小限制时提示 `apps/desktop/chat/src/App.tsx:1097`
- **添加文件夹** [menu-item] → 选择文件夹作为附件/上下文 → 输入框出现文件夹 pill；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1098`
- **技能**（/） [menu-item] → 在输入框插入“/”触发技能选择 → 出现技能候选；失败/禁用：没有可用技能时无候选 `apps/desktop/chat/src/App.tsx:1099`
- **引用**（@） [menu-item] → 在输入框插入“@”触发文件/时刻/选中内容引用 → 出现引用候选；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1100`
- **输入框（说说要改什么）** [input] → 输入指令；支持 @ 引用文件/skill/时刻/当前选中内容；粘贴文件会变成附件 → 发送按钮按是否有内容启用；失败/禁用：空内容不能发送 `apps/desktop/chat/src/App.tsx:1104-1124`
- **发送修改指令**（Enter） [button] → 把这条消息发给当前 Agent，开始新一轮 → 消息进入对话；Agent 开始工作；按钮变停止；失败/禁用：空内容禁用；Agent 未连接/上下文过长时提示 `apps/desktop/chat/src/App.tsx:1126-1137`
- **停止**（Esc） [button] → 取消当前 Agent 回合 → 回合标记为已停止；输入框恢复发送；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1126-1137`
- **模型 / 智能体** [button] → 打开模型与智能体选择：切换 Agent、选模型/配置、打开设置连接 → 当前会话使用所选 Agent/模型；设置保存在会话；失败/禁用：Agent 未安装/未登录/模型不可用时显示状态并提供设置入口；选项读取失败可重试 `apps/desktop/chat/src/App.tsx:1140-1148`
- **社区** [button] → 在 Studio 里打开 Community 窗口 → Community 窗口出现；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1157-1163`
- **素材库** [toggle] → 在对话旁展开/收起 Studio 的素材抽屉 → 素材面板打开时只保留输入框浮在下面；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1165-1169`
- **允许 / 不允许（Agent 权限卡）** [button] → 从 Agent 给出的选项中允许一次，或“不允许”（关闭卡片等同拒绝） → 回合继续或按拒绝处理；失败/禁用：不回答时回合保持等待 `apps/desktop/chat/src/components/AgentPermissionCard.tsx:25-51`
- **问题选项 / 其他… / 发送（Agent 提问卡）**（数字键 1…N；Esc 跳过） [button] → 点选项或按数字作答；选“其他…”输入自由回答；关闭卡片跳过 → 答案作为该工具调用结果，Agent 在同一回合继续；失败/禁用：未回答时回合保持等待；跳过则 Agent 自行判断 `apps/desktop/chat/src/components/TurnQuestionCard.tsx:41-101`
- **会话历史（标题栏）** [button] → 打开会话历史菜单：新对话、搜索、选择、固定、重命名、归档 → 菜单出现；选择后切换会话；失败/禁用：没有会话时显示“暂无对话” `apps/desktop/chat/src/components/ConversationSessionBar.tsx:137-151`
- **新对话** [button] → 为当前项目开始一条新会话 → 对话清空，历史保留；失败/禁用：已是新对话时提示 alreadyNew `apps/desktop/chat/src/components/ConversationSessionBar.tsx:151`
- **会话（选择/固定/重命名/归档）** [button] → 点会话切换；行内按钮固定、重命名、归档/取消归档 → 当前会话切换；列表排序/状态更新；失败/禁用：正在运行的会话不可归档 `apps/desktop/chat/src/components/ConversationSessionBar.tsx:191-219`
- **搜索会话** [input] → 按标题过滤会话 → 列表过滤；无匹配提示 sessionHistoryEmpty；失败/禁用：无 `apps/desktop/chat/src/components/ConversationSessionBar.tsx:281-290`
- **跳到最新** [button] → 平滑滚动到最新消息 → 视口回到底部；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1238-1244`
- **复制消息** [button] → 复制该条消息文本 → 剪贴板更新并短暂显示“已复制”；失败/禁用：剪贴板不可用时无反馈 `apps/desktop/chat/src/components/ProjectConversation.tsx:648-650`
- **撤销这一轮** [button] → 确认后撤销该轮对项目文件的改动 → 项目回到该轮之前；对话记录保留；失败/禁用：文件已被后续改动时提示无法精确撤销 `apps/desktop/chat/src/components/ProjectConversation.tsx:730-732`
- **切换账户 / 使用账户模型** [button] → 打开设置切换账户，或改用账户提供的模型 → 会话/账户状态改变；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1304-1308`
- **上下文过长 · 新对话** [button] → 开始新会话继续工作 → 新会话打开，旧会话保留；失败/禁用：无 `apps/desktop/chat/src/App.tsx:1323-1326`

## U4 画布生成素材 → 连线 → 送到剪辑 → 粗剪

### OF-CANVAS 画布（节点工作台）

进入：顶栏工作台切换到画布；资源中心“画布”新建项目；示例的画布

- **文本 / 图片生成 / 视频生成 / 音频生成** [button] → 在视图中央创建一个对应类型的节点 → 画布出现新节点；生成类节点打开其面板；失败/禁用：没有连接生成服务时生成节点提示去设置连接 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:107-138`
- **素材库（风格库/运镜库）** [menu-item] → 打开素材库菜单，选风格或运镜库 → 对应库面板出现，可把风格/运镜放到节点；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:139-156`
- **主体库** [button] → 打开主体库：人物/物品/场景，可新建、编辑、放到画布 → 主体库面板出现；失败/禁用：无主体时显示空状态与新建入口 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:157-159`
- **模板** [button] → 打开内置/自有模板菜单，点击放到画布 → 模板节点组出现在画布；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:160-162`
- **资产库（生成历史）** [button] → 打开生成历史：已生成/已上传/本项目/全部项目，按图片/视频/音频筛选 → 历史面板出现，可把素材放回画布；失败/禁用：无历史显示“暂无历史记录” `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:163-165`
- **上传** [button] → 从本机选文件，上传进项目并放到画布 → 文件节点出现；上传进度显示；失败/禁用：不支持/不可读文件提示 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:166-168`
- **选择 / 抓手（工具）**（V 选择；H 抓手） [toggle] → 在点选节点与拖动画布之间切换 → 指针行为改变；按钮显示当前/另一种工具；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:174-230`
- **快捷键（? 面板）** [button] → 打开画布快捷键面板：创作/缩放/移动/其他 → 面板出现，Esc/点外部关闭；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/chrome.tsx:196-230`
- **双击画布空白**（/ 或 Tab） [button] → 在双击处打开“添加节点/上传/从素材库选择/模板”菜单 → 添加菜单出现在该位置；失败/禁用：菜单已打开时不重复触发 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1929-1936`
- **节点右键菜单** [context-item] → 打开节点菜单：生成/停止、送到剪辑、加到时间轴、查看/下载、复制图片、引用、复制/副本/粘贴、编组、颜色、存为模板、删除 → 菜单打开，命令作用于该节点（必要时先选中）；失败/禁用：不可执行的项按状态禁用并给出原因 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1827-1876`
- **生成 / 重新生成**（⌘/Ctrl+Enter） [menu-item] → 按连线顺序生成；已生成且输入未变的可跳过 → 节点显示生成中/新版本；产出文件进 assets/；失败/禁用：没有可用服务时禁用并提示 noService；失败显示 failedTitle `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1834-1837`
- **停止生成** [menu-item] → 中止这次生成 → 节点回到可生成状态；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1834-1835`
- **送到剪辑** [menu-item] → 把连入的片段按连线顺序放到时间线末尾 → 剪辑工作台时间线新增片段；toast 报告数量；失败/禁用：没有连入片段时提示 cut.waiting/cut.empty `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1838`
- **加到时间轴** [menu-item] → 把该文件直接加到剪辑时间线 → 时间线新增片段；失败/禁用：文件已不在项目时提示 missing `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1839`
- **全屏查看 / 下载 / 在素材库中显示 / 复制到剪贴板** [menu-item] → 全屏预览、下载、在媒体池定位，或把图片写入系统剪贴板 → 查看器/下载/定位；剪贴板更新并 toast；失败/禁用：剪贴板不可用/文件缺失时 toast 错误 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1840-1856`
- **复制 / 创建副本 / 粘贴 / 删除**（⌘/Ctrl+C、D、V；⌫） [menu-item] → 复制所选、偏移创建副本、在指针处粘贴、删除所选 → 画布节点/连线改变；可撤销；失败/禁用：剪贴板为空时粘贴禁用并提示 nothingCopied `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1859-1875`
- **将所选编组 / 取消编组**（⌘/Ctrl+G；⇧⌘/Ctrl+G） [menu-item] → 把所选节点收进一个分组框，或把分组拆开 → 画布出现/移除分组框；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1866-1868`
- **分组颜色** [menu-item] → 从灰/红/橙/黄/绿/蓝/紫中选颜色 → 分组框颜色改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1869-1873`
- **存为模板 / 全部生成（分组）** [menu-item] → 把分组存成可复用模板；或按连线顺序生成组内全部内容 → 模板进入添加菜单；组内节点开始生成；失败/禁用：组内内容都已最新时提示 upToDate `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1862-1863`
- **画布空白右键菜单** [context-item] → 上传、在此添加、撤销/重做、粘贴、全选、适应屏幕 → 菜单打开；命令作用于画布；失败/禁用：无可撤销/剪贴板时相应项禁用 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1878-1893`
- **连线右键 · 首先 / 删除连线** [context-item] → 把该输入调到第一位，或删除这条连线 → 输入顺序/连接关系改变；失败/禁用：无 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1894-1905`
- **画布快捷键（撤销/复制/粘贴/副本/全选/编组/引用/删除/缩放）**（⌘Z、⇧⌘Z、⌘C、⌘V、⌘D、⌘A、⌘G、⇧⌘G、⌘L、⌫、⌘0、⇧1） [shortcut] → 执行对应画布操作 → 画布状态改变；可撤销；失败/禁用：输入框/对话框/菜单打开时不触发 `packages/openfilm/studio/ui/src/components/canvas/CanvasView.tsx:1738-1792`

- OF-TIMELINE 时间线（交互见上文）

## U5 Agent 对话 → 权限/提问 → 改动项目 → 撤销这一轮

- OF-AGENT Agent 对话（桌面版）（交互见上文）

- OF-SHELL 编辑器外壳 / 顶栏与全局入口（交互见上文）

- OF-TIMELINE 时间线（交互见上文）

## U6 设置 → 连接服务/智能体 → 字幕转写或画布生成可用

### OF-SETTINGS 设置（通用/服务/智能体/快捷键）

进入：应用菜单 → 设置；字幕/画布/调色里的“去设置连接服务”；CmdOrCtrl+,

- **搜索设置** [input] → 按分组名与页面上的每句话过滤左侧分区 → 左侧只显示匹配分区；无结果显示 settings.noResults；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:102`
- **通用 / 智能体 / 服务 / 键盘快捷键 / 高级 / 开发者** [tab] → 切换到对应设置页 → 右侧显示该页；失败/禁用：智能体只在桌面版显示；被搜索过滤掉的分区不可选 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:34-37`
- **主题（跟随系统/浅色/深色）** [toggle] → 切换界面主题 → 整个 Studio 立即换主题并记住；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:156-167`
- **语言** [input] → 选择界面语言（跟随系统或指定） → 界面文案立即切换；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:169-183`
- **存储（打开）** [button] → 打开存储页：项目位置、占用与清理 → 进入 General/Storage 子页，可返回通用；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:186-189`
- **智能体做完时提醒（通知）** [toggle] → 开启/关闭系统通知 → 设置写入桌面端；失败/禁用：宿主未提供通知能力时不显示 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:196-214`
- **自动保存版本** [toggle] → 开启/关闭编辑时的自动版本 → 写入 Studio prefs；失败/禁用：保存失败时回滚开关 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:271-288`
- **代理（proxies）** [toggle] → 开启/关闭重素材的代理预览 → 有代理的素材播放轻量副本；预览自动重载；失败/禁用：代理生成失败时提示 proxyFailed `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:233-238`
- **代理高度（540p/720p/1080p）** [toggle] → 选择代理分辨率 → 重新生成/使用对应高度的代理；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:239-252`
- **页面按窗口大小绘制 / 生成精细预览** [toggle] → 控制页面预览的绘制尺寸与迟播区间是否预渲染 → 预览行为改变，设置保存在本机；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:253-262`
- **检查更新** [button] → 向 npm 检查新版本 → 显示“已是最新/有新版本”或检查失败；失败/禁用：失败提示 settings.about.failed `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:317-339`
- **网页更新（npx 更新）** [button] → 运行最新版 OpenFilm 更新并重启 Studio → 显示更新中/等待/失败状态；失败/禁用：导出中/生成中会等待并说明；失败提示 update.webFailed `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:343-359`
- **重启并更新（桌面版）** [button] → 重启应用并安装更新 → 应用重启到新版本；失败/禁用：Agent 忙/导出中/安装失败时说明原因并保留按钮 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:410-429`
- **播放统计（开发者）** [toggle] → 在预览角上显示 fps/丢帧 → 预览右上角出现统计；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:471-476`
- **显示改动 / 显示完整日志（开发者）** [toggle] → 控制对话里每轮显示文件改动与完整日志 → 对话轮次展开内容改变；失败/禁用：宿主未提供开发者设置时不显示 `packages/openfilm/studio/ui/src/components/settings/SettingsModal.tsx:478-491`
- **快捷键方案（录制/清除）** [button] → 点动作键位开始录制新组合；× 清除；冲突时提示替换 → 草稿键位更新；保存后才生效；失败/禁用：冲突提示并给出取消/替换；内置方案只读 `packages/openfilm/studio/ui/src/components/settings/ShortcutsSection.tsx:205-236`
- **恢复默认 / 取消 / 保存（快捷键）** [button] → 恢复默认、放弃草稿或保存方案 → 键位生效并写入本机；列表刷新提示；失败/禁用：没有改动时取消/保存禁用 `packages/openfilm/studio/ui/src/components/settings/ShortcutsSection.tsx:280-287`
- **连接 / 断开 / 安装组件（智能体）** [button] → 登录/连接 Agent、断开、打开安装页或安装组件 → 行状态变为已连接/可用/需更新；失败/禁用：需要密钥/未安装/WSL/离线/启动失败分别提示；安装需确认 `packages/openfilm/studio/ui/src/components/settings/AgentsSection.tsx:250-288`
- **在对话中显示（智能体开关）** [toggle] → 决定该 Agent 是否出现在对话的模型/智能体菜单 → 对话菜单相应增减；失败/禁用：无 `packages/openfilm/studio/ui/src/components/settings/AgentsSection.tsx:344-349`
- **全部检查更新 / 刷新检查** [button] → 检查所有 Agent 更新，或重新探测本机 Agent → 行状态/版本更新；失败/禁用：检查失败显示错误状态 `packages/openfilm/studio/ui/src/components/settings/AgentsSection.tsx:442-448`
- **连接 / 添加密钥 / 断开（服务）** [button] → 登录服务、粘贴 API key、使用环境变量，或断开服务 → 服务变为已连接/未连接；生成能力可用性改变；失败/禁用：密钥无效/登录取消时提示；无网络时说明 `packages/openfilm/studio/ui/src/components/settings/ProvidersSection.tsx:216-255`
- **添加自定义服务** [button] → 添加自定义 OpenAI 兼容服务 → 服务出现在列表；失败/禁用：表单校验失败时提示 `packages/openfilm/studio/ui/src/components/settings/ProvidersSection.tsx:280-290`

- OF-CAPTIONS 字幕（生成、编辑与样式）（交互见上文）

- OF-CANVAS 画布（节点工作台）（交互见上文）

- OF-COLOR 调色工作台（交互见上文）

## U7 项目库管理：打开 / 重命名 / 复制 / 移动 / 删除

- OF-LAUNCHER 启动页 / 资源中心（交互见上文）

- OF-PROJECTS 项目浏览器 / 项目卡片（交互见上文）

## U8 素材库/模板/音乐 → 试用 → 放入影片

- OF-MEDIA 素材库 / 媒体池（交互见上文）

- OF-VIEWER 预览舞台 / 播放（交互见上文）

- OF-TIMELINE 时间线（交互见上文）

## U9 调整工作台布局并保存；查看/恢复版本

- OF-SHELL 编辑器外壳 / 顶栏与全局入口（交互见上文）

## 未在代码中找到证据的假设

以下内容是原型若出现、但原版 0.4.0 代码中没有对应交互或入口的假设，不应写进“原版按钮”：

1. 没有找到原版 Studio 内的“新建项目命名”对话框：新建项目立即以 Untitled/Untitled 2 创建，之后在标题或项目菜单里重命名（ProjectsLibrary.tsx:365-375, 213-231）。
2. 没有找到 Studio 网页内的顶部“文件”菜单：New Tab/Open Project/Close Tab 由桌面版 Electron 菜单提供（apps/desktop/src/menu.mjs:93-104）；浏览器版没有这些菜单项。
3. 没有找到“保存”按钮或 Cmd+S：影片改动自动写入 film.html，编辑历史/版本历史负责回退（ProjectView.tsx:5-8, shell/history.tsx）。
4. 没有找到导出完成后的系统通知或自动打开：导出完成后只在导出队列托盘中提供“打开/在文件管理器中显示”（ExportTray.tsx:193-204）。
5. 没有找到项目级的全局撤销：Cmd+Z 只撤销当前影片编辑；跨会话/跨项目回退靠版本历史（Timeline.tsx:4268-4287, shell/history.tsx）。
6. 浏览器版 Studio 没有 Agent 对话：Community 在应用菜单里，对话只在桌面版（apps/desktop/chat/src/App.tsx）；原型若在网页里画 Agent 对话，属于跨端合并假设。
7. 画布没有独立的“导出”按钮：画布产出通过“送到剪辑/加到时间轴”进入影片后再从剪辑导出（CanvasView.tsx:1838-1839）；原型若给画布单独导出，属于假设。
8. 放映室不能编辑影片：它只播放并生成时刻/区间/区域引用给对话（plugins/screening/index.tsx:1-8, Stage.tsx:51-69）。
9. 没有找到逐字时间轴编辑：字幕有逐字动画与文字稿剪除，但逐字时间只能由转写/文件给出（CaptionInspector.tsx:194-247）。
10. 没有找到触摸/移动端专用布局：交互以鼠标/键盘为主，画布支持双指平移缩放（CanvasView.tsx:1-14）；原型若假设移动端工具栏，属于假设。
11. 没有找到 Studio 内的“帮助/文档”总入口：只有工作台的 ? 指南、放映室快捷键表和 Community 链接（top-bar.tsx:79-96, screening/index.tsx:324-332）。
12. 没有找到“退出登录/删除账户”的完整流程：设置里主要是连接/断开服务与切换账户（ProvidersSection.tsx:216-255, AgentsSection.tsx:250-288）。
13. 没有找到 .openfilm/项目包导入：打开项目只有文件夹、GitHub、示例与复制（ProjectsLibrary.tsx:397-425, 647-655）。
14. 没有找到字幕“逐字时间轴”或“卡拉 OK 时间微调”界面：只有逐字动画参数（CaptionInspector.tsx:260-265, CaptionWords.tsx）。
15. 没有找到“把素材拖到时间线”的按钮型入口：这是拖放手势，代码里是卡片 draggable + 时间线 onDrop（LibraryDrawer.tsx:1096-1099, Timeline.tsx:5749-5751）；原型若画成按钮，属于交互简化。
