# 来源与第三方许可

本仓库的原创修改按根目录 [LICENSE](LICENSE)（MIT）提供；从其他项目继承
的代码和资源保留原许可，不因本仓库的 MIT 许可而重新授权。

| 组件 | 来源 | 许可 | 涉及范围 |
| --- | --- | --- | --- |
| Machine Stats | [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools/tree/fd3d86615fce5d5b498021b0bc32d5cb61d1378a/packages/machine-stats) | [Apache-2.0](LICENSES/herdr-powertools-Apache-2.0.txt) · [NOTICE](LICENSES/herdr-powertools-NOTICE.txt) | mods/machine-stats |
| Auto Title | [herdr-auto-title](https://github.com/kryptamine/herdr-auto-title/tree/bd46997c5ce4c6898d1e902916fe2560555f5ad7/mod) | [MIT](LICENSES/herdr-auto-title-MIT.txt) | mods/auto-title，服务程序单独安装 |
| herdr-swarm-kit | [MomoChenisMe/herdr-swarm-kit](https://github.com/MomoChenisMe/herdr-swarm-kit/blob/19492fa2e1637ff782793ce1f45b3ae29d30de80/swarm/swarm) | [MIT](LICENSES/herdr-swarm-kit-MIT.txt) | tools/herdr-team/core/swarm.py 的共享文档与事件等待逻辑 |
| Herdr 内置 mod | [herdrdev/herdr-app](https://github.com/herdrdev/herdr-app) | [Apache-2.0](LICENSES/Apache-2.0.txt) | files-plus 基于 Files 0.1.9；preview-plus 的目录枚举与浏览基于内置 Files 0.1.11；tabs-graph 基于 Herdr 0.1.18 内置 Tabs（含 win-*.svg 窗口按钮图标）；git-changes 的 panel.js、diff.js、git.js 部分代码基于 Changes 0.1.11 |
| beautiful-mermaid | [lukilabs/beautiful-mermaid](https://github.com/lukilabs/beautiful-mermaid) 1.1.3 | [MIT](LICENSES/beautiful-mermaid-MIT.txt) | preview-plus 的 `mermaid.bundle.js`（未修改的库源码） |
| elkjs | [kieler/elkjs](https://github.com/kieler/elkjs) 0.11.1 | [EPL-2.0](LICENSES/elkjs-EPL-2.0.txt) | preview-plus 的 `mermaid.bundle.js` 内嵌布局引擎；构建期补丁处理冻结原型、QuickJS 全局与同步消息分发，版权声明见 [elkjs-NOTICE](LICENSES/elkjs-NOTICE.txt) |
| entities | [fb55/entities](https://github.com/fb55/entities) 7.0.1 | [BSD-2-Clause](LICENSES/entities-BSD-2-Clause.txt) | preview-plus 的 `mermaid.bundle.js`（未修改的实体解码） |
| Herdr Files Plus | [jjongkwann/herdr-files-plus](https://github.com/jjongkwann/herdr-files-plus) | [MIT](LICENSES/Herdr-Files-Plus-MIT.txt) | preview-plus 的 `mermaid.js` 改编其 SVG 颜色/字体转换与文件缓存，新增输入上限、图表子集校验与主题缓存；`build/build.mjs` 改编其 QuickJS 补丁（构建脚本不入运行时） |
| Cria File Preview | [gsydler/cria-file-preview](https://github.com/gsydler/cria-file-preview) | [Apache-2.0](LICENSES/Cria-APACHE-2.0.txt) | preview-plus 的 `structured.js` 改编其 JSON Pointer 转义与 CSV 引号状态解析思路；遍历、严格错误与编辑集成有改动 |
| Radix Colors（历史） | [radix-ui/colors](https://github.com/radix-ui/colors) | [MIT](LICENSES/Radix-MIT.txt) | preview-plus 早期版本使用其调色板，当前使用宿主主题；保留声明 |
| herdr-mods | [linziyanleo/herdr-mods](https://github.com/linziyanleo/herdr-mods) | MIT（其原创部分） | files-plus、preview-plus 的上游整理与部分实现，含 preview-plus/icons 的自绘线条图标（仿 Lucide 风格，上游未单独声明其来源） |
| herdr-git-changes | [aBER0724/herdr-git-changes](https://github.com/aBER0724/herdr-git-changes) | MIT | git-changes 上游 |
| herdr-git-graph | [rabeeh-ta/herdr-git-graph](https://github.com/rabeeh-ta/herdr-git-graph) | [MIT](LICENSES/MIT-herdr-git-graph.txt) | git-changes 的 lanes.js、history.js、git.js、menu.js 部分代码 |
| Lucide | [lucide.dev](https://lucide.dev) | [ISC；部分派生自 Feather（MIT）](LICENSES/Lucide.txt) | git-changes/icons（随目录附 [LICENSE-lucide.txt](mods/git-changes/icons/LICENSE-lucide.txt)）、files-plus 的 settings.svg |
| Material Icon Theme | [material-extensions/vscode-material-icon-theme](https://github.com/material-extensions/vscode-material-icon-theme) | MIT | files-plus/icons，许可见 [mods/files-plus/LICENSE-material-icon-theme.txt](mods/files-plus/LICENSE-material-icon-theme.txt) |

重新分发本仓库或其中某个 mod 目录时，请保留 `LICENSE`、本文件和
`LICENSES/`（其中包含 preview-plus 的 Mermaid 渲染器依赖许可），以及各
mod 目录内附带的许可文件（files-plus 的 `LICENSE-material-icon-theme.txt`、
git-changes/icons 的 `LICENSE-lucide.txt`）。
