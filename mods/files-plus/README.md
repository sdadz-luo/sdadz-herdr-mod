# files-plus

Herdr 的文件树面板：文件夹树、多根工作区、文件名搜索、浏览模式、右键菜单、
拖拽插入 `@`、从系统拖入复制、内置文本预览、VS Code 风格文件图标。克隆自
Herdr 自带的 `files` 面板（0.1.9）。

## 随上游同步的功能

- **文件名搜索**（`search.js`）：支持首字母、顺序字母和路径词匹配，未展开
  的工作区文件也能搜到，结果按匹配度排序；多根工作区会标出结果所属的根。
- **浏览模式**（`browsing.js`）：标题栏「更改文件夹」可临时浏览其他目录，
  不改变工作区根；「使用终端文件夹 / 使用工作区文件夹」返回默认位置。
- **工作区上下文**（`actions.js` 的 `insertWorkspaceContext`）：多根工作区
  时，根目录右键菜单可把各根路径粘贴到 agent 输入框，由你决定何时提交。
- **切换焦点的终端位置保持**：面板失焦再回来时沿用原来的目录。

## 本地修改

- **VS Code 风格图标**（`tree.js` 的 `iconFile()`、`icons.js`、`icons/`）：
  图标表取自 `amster93/herdr-file-icons` 的 Material Icon Theme 5.40.0
  （MIT，见 `LICENSE-material-icon-theme.txt`），按 VS Code 的规则匹配：
  路径规则 → 文件名 → 最长扩展名；文件夹按名称匹配，展开时用 open 变体，
  浅色主题优先用浅色变体。原来固定的 `file.svg` / `folder.svg` 不再使用。
- **用系统默认应用打开**：文件树右键菜单新增「打开」，对任意本地文件可用
  （Word、PDF、PPT、HTML、压缩包、可执行文件等），交给系统文件关联；
  远程文件与目录不启用。Windows 用 `explorer.exe`；它转交请求给已运行的
  shell 后自身可能非 0 退出，打开与「在资源管理器中显示」不据此判失败。
- **从系统拖入即复制**（`tree.js` 的行与 `workspace.js` 的 `dropFiles`）：
  把文件或文件夹从资源管理器等拖到文件树上，直接复制到落点目录——文件夹行/
  根行落到该文件夹，文件行落到它的父文件夹，空白处落到当前活动根目录。
  只复制不移动（平台不提供拖拽修饰键）。同名自动生成 `name copy`、
  `name copy 2`，与右键「粘贴」规则一致；源已在目标文件夹、或文件夹拖进
  自身/子目录时拒绝。Windows 下整批交给一次 PowerShell，任务 JSON 以单引号
  字符串嵌入脚本，避免 `-Command` 把尾部参数当脚本重解析；拖入远程工作区
  暂不支持。复制任务挂在面板的 `AsyncContext` 上，不会因文件树刷新回收行
  视图而中断。
- **PowerShell 参数改为嵌入脚本**（`actions.js` 的 `powershell()`、
  `workspace.js` 的 `directory()`）：PowerShell 的 `-Command` 会把尾部参数
  重新当脚本解析，含空格、引号或花括号的路径会被截断（`C:/My Docs/a.txt`
  只剩 `C:/My`），右键「粘贴」「新建」「重命名」和 node 不可用时的目录读取
  都会受影响。现在参数由 `psQuote()` 转成单引号字符串嵌进脚本（`'` 翻倍），
  命令行不再跟参数。
- **汉化**：界面文字、菜单、错误提示。
- **Windows 中文文件名修复**：`roots.js` 里的路径归一化处理。
- **目录读取重构**（`workspace.js`）：
  - 本地 Windows 用 `node -e` 一次读取目标目录和最多 8 个子目录，
    约 70ms（原 PowerShell 实现每次约 350ms）。
  - 子目录列表只作为**一次性预取**：只供下一次展开使用，用完即丢。
    已展开的目录每次刷新都重新读取，不会显示陈旧内容。
  - 展开后后台预取下一层。
  - node 不可用或读取失败时回退 PowerShell 单目录读取；远端机器仍用
    `sh` 并轮询，不走预取。
  - 路径始终作为 `node` 的独立参数传入，不拼进命令字符串。
- **watch 变更的路径匹配**（`roots.js` 的 `pathKey()`、`workspace.js` 的
  `changedDirectories`）：herdr 交来的根路径在 Windows 下是反斜杠，`joinPath`
  拼出的子目录混用 `/`，`dirname()` 又统一成 `/`，直接比较会让 watch 报来的
  变更匹配不到任何已展开目录——外部移入文件后侧边栏不更新。现在比较前按归一
  后的键找回原路径（Windows 忽略大小写）。watch 点名要刷新的目录也不再使用
  一次性预取，避免旧列表盖掉刚发生的变更。
- **所有文件交给 preview-plus**（`workspace.js` 的 `openFile`）：去掉原来的
  `RICH` 扩展名限制，`.c`、`.py`、`.json` 等也进 preview-plus 编辑，不再落
  只读的内置预览。
- **降低后台刷新**：本地目录树的兜底刷新在面板可见时每 10 秒一次，隐藏时
  每 5 分钟一次；内置只读预览改由 `watchFolder` 驱动，不再每 10 秒重读。
  watch 只是即时通道：实测 Herdr 的 `watchFolder` 在 mod 热重载过后会静默
  失效，而 `watches` 里仍有记录，所以不能把它当作唯一刷新来源。
- **打开文件前查重**（`open-files.js`）：Windows 上改由 `node` 转发
  `hc connect`，请求以十六进制传参并保持 stdin 到收到回复为止。原实现用
  PowerShell 管道，PowerShell 会把命令行上的 JSON 当脚本重新解析，且 `hc`
  在 stdin 提前关闭时会丢掉回复，于是每次点第二个文件都报“无法检查已打开的
  文件”。查重失败时按“没打开过”处理，直接开新标签，不再挡住打开动作。
- **点击不再被焦点变化吞掉**（`workspace.js` 的 `openFile`）：原来打开完会用
  面板的 location key 校验，而这个 key 随焦点变化——第一个文件打开后焦点移到
  新标签，第二次点击就被判为“上下文已变”而静默丢弃。现在只在新的一次点击或
  面板销毁时取消，打开动作只用点击当时记下的空间和目标。

## 预览与编辑范围

装 preview-plus 时，所有文件都交给它打开，不再按扩展名分流；文本类文件
可以直接编辑保存（详见 preview-plus 的说明）。

内置预览（`role: "preview"` 标签，`EditorState` 固定 `readonly: true`）
只在两种情况下兜底：

- 没有安装 preview-plus；
- 打开位置设为「在右侧栏内打开」，但没有可用的配对布局。

## 上游与补丁

上游是 `linziyanleo/herdr-mods` 的 `files-plus`。
本地修改记录在 `patches/files-plus-local.patch`，按工作区的补丁流程重新生成。

## 注意

- `herdr-app check` 只验证首屏，展开、右键菜单、预览要手动点一遍。
- 目录读取依赖 PATH 里的 `node`；没有时会自动回退，速度变慢。
- 多根工作区沿用上游的平台限制，Windows 上不启用：添加根目录按钮
  隐藏，面板始终显示单根。
