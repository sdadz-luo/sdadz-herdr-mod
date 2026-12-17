# preview-plus

Herdr 的文件预览面板：文本、Markdown（含 Mermaid 图表与大纲）、JSON/CSV/TSV
结构化预览、图片、PDF，支持编辑保存、源码导航（转到行/查找）、缩放、翻页。

文件树由 files-plus 负责，本 mod 只接收它交过来的文件：
tab/分屏模式下读 `props.file`，右侧配对模式下读 `shared("preview-plus.target")`。
单独打开（没有文件也没有配对目标）时，上游内置的文件树可作为兜底浏览。

## 随上游同步的功能

- **Markdown 渲染增强**：标题大纲、锚点链接、内嵌 Mermaid 图表；图表渲染器
  打包在 `mermaid.bundle.js`，运行时不需要 Node 或浏览器。
- **JSON/CSV/TSV 结构化预览**：表格化浏览，可切回源码编辑原文。
- **源码导航**：工具栏「转到行」（`行:列`）和「在源码中查找」，查找基于
  当前显示内容（含未保存修改）。
- **远程图片/PDF 本地副本**：在 props 里配置 `localSyncRoots` 后，可预览
  其他机器上已同步到本地的同名图片/PDF，界面会标注「本地副本」。默认关闭。
- **固定与跟随**：配对模式下可固定当前文件，再点其他文件不会切走。

## 本地修改

- **GBK/GB18030 双向兼容**（`encoding.js`）：Herdr 的读写接口只认 UTF-8，
  这里在原生读取失败或出现替换字符时改用 Python 3 读字节、探测编码
  （UTF-8 → GBK → GB18030），保存时按原编码写回并做字节级冲突检测。
  UTF-8 文件仍走原生接口，不额外起进程。
- **Markdown 默认源码编辑**：打开 `.md` 直接进编辑器，工具栏「预览」按钮
  切换渲染视图，不再需要先点「源码」。
- **语言映射扩充**：覆盖 Herdr 内嵌语法集支持的常见扩展名；`Makefile`
  按文件名识别。语法集里没有的语言（Kotlin、Swift、Dart、PowerShell、
  Dockerfile、CMake 等）显示为纯文本。
- **watch 事件去抖**：同一文件的连续事件合并成 500ms 后的一次 reload，
  一次保存不会让 GBK 文件重复启动 Python。
- **刷新兜底与重新打开**：
  - `watchFolder` 返回空批次（被释放或回收）时暂停 1 秒重新注册；被拒绝
    （例如超过 64 个待处理 watch）时按 1 秒→30 秒退避重试，不会永久停掉
    实时刷新。
  - 本地文本在窗口可见且激活时每 30 秒 `reload` 一次，只走原生读取；
    本地图片/PDF 仍保持 5 分钟签名兜底，避免每分钟起 Python。
  - 窗口从后台回到前台、切到 preview-plus 标签，或在侧边栏重复点开同一
    文件（配对模式 selection 变化、tab 模式 files-plus 发 `preview-plus.refresh`）
    时立即重读磁盘；内容与草稿状态都没变时不重渲染。内嵌图片变化会清掉
    会话缓存并重跑 Markdown stage。
- **加载与写入减负**：
  - Markdown 默认源码模式；渲染用的图片和 Mermaid 在首次切到「预览」时才
    stage，打开 .md 不再先跑一遍全部图表和图片。
  - 内嵌图片按「机器 + 路径」在会话内缓存，主题切换和重复预览复用；
    图片读取在整个 mod 内最多 4 个并发（跨文档共享），不再逐张串行起进程。
  - 草稿写入去抖 400ms，关闭时仍同步落盘。
  - Markdown 的标题、图表和图片引用按文本缓存，主题切换只重渲染图表，
    不再重扫整篇文档。
  - JSON 结构化预览按「解析结果 + 展开版本」缓存行表，滚动和悬停不再每帧
    重走最多 1 万个节点。
- **汉化**：工具栏、状态提示、错误信息。
- **Windows 中文文件名修复**：`paths.js`、`media.js`。
- **Windows 目录树中文乱码**：`tree.js` 的 PowerShell 枚举在命令开头把
  `[Console]::OutputEncoding` 设为 UTF-8；此前 `powershell.exe` 按系统 ANSI
  代码页输出，非 ASCII 目录名显示为 `�`。
- **保留上游文件树作为兜底**：单独打开 preview-plus 且没有文件传入时，显示
  上游的目录浏览；由 files-plus 传入文件时不受影响。上游 2026-11 起重新
  引入并增强了 `tree.js`，本地不再删除它。
- **打开文件不误判失败**：Windows 用 `explorer.exe` 打开时，它把请求转交给
  已运行的 shell 后自身可能非 0 退出，`media.js` 的 `openFile()` 不再检查
  退出码。

## 上游与补丁

上游是 `linziyanleo/herdr-mods` 的 `preview-plus`。
本地修改记录在 `patches/preview-plus-local.patch`，按工作区的补丁流程重新生成。

## 编辑范围

- 本地 UTF-8、GBK、GB18030 文本都能编辑，`Ctrl+S` 保存。保存带内容比对，
  磁盘被外部改动时提示冲突，不会静默覆盖；未保存草稿存 localStorage，
  重开可恢复。
- 非 UTF-8 文件在工具栏显示编码标签（如 `GBK`）；保存仍按原编码写回，
  不会把项目文件改成 UTF-8。GBK 无法表示的字符会在保存时报错。
- Markdown 默认打开为源码编辑器，点工具栏「预览」查看渲染结果。
- 以下情况只读：远程文件（`on` 不为空）、超过 40 万字符被截断的文件、
  图片与 PDF、UTF-16 文件。只读时工具栏显示锁形图标，悬停有原因。
- files-plus 现在把所有文件都交给本 mod，不再只限 Markdown 和媒体。

## 依赖

- Python 3：图片预览，以及 GBK/GB18030 转码。只用标准库，无第三方包。
  找不到 Python 时 GBK 文件退化为乱码显示，UTF-8 文件不受影响。
- Mermaid 渲染器随 mod 打包，运行时不需要 Node、浏览器或网络。
- PDF 预览只在 macOS 可用（PDFKit）。
- 远程文件只能纯文本预览，不能保存。

## 注意

- `herdr-app check` 只验证首屏，Markdown 渲染、Mermaid、结构化预览、
  源码导航、图片缩放要手动点。
- 上游兜底文件树没有 files-plus 的预取，远程目录仍按 10 秒轮询刷新；
  日常使用建议由 files-plus 传入文件。
