# 智能标题

Windows 版 Herdr App 的中文标签命名组件。Ctrl+Alt+T 打开状态面板，可暂停和恢复。
暂停后不会发起新请求，已发出的请求仍可能计费。仅改 Herdr 标签，不改 Agent 的会话名称。

## 安装

需要 Python 3.11+、requests、Herdr App、Codex 和 Claude Code。
先停用其他自动改名工具。确认 Codex 当前提供商使用 HTTPS Responses 接口、
通过 env_key 指定环境变量，且允许调用 `deepseek-v4.1-flash-1214`。

从仓库根目录执行以下命令。第一条使用 Git Bash，第二条使用本机 Windows Python。

```sh
bash scripts/install.sh smart-title
python -B scripts/smart_title.py
```

注册脚本追加两个 Stop 钩子，并将 Ctrl+Alt+T 从旧 Auto Title 切换到智能标题。
在 Codex 的 `/hooks` 中审查并信任指向 `mods/smart-title/title.py` 的 Stop 命令。
若当前进程没有重新加载钩子，在新会话验证。更换 Python 路径前先用旧环境移除钩子。
更换 Codex 提供商后重新运行注册脚本以更新接口及环境变量名。

## 数据与行为

普通 Claude Code 会话在主会话 Stop 时更新。对于 herdr-team 创建的
`Claude · 任务号` 标签，仅当近期对话中有匹配的领取指令时才接管。
委托命令会从摘要输入中去除，任务主题取自会话回复。

- 仅处理本机 Herdr 单终端中的 Codex、Claude Code。跳过多终端、已收起和手动命名的标签。纯数字视为默认编号，清空标题可交还自动管理。
- 每轮结束时从会话 JSONL 末尾最多读取 4 MiB，只提取近三轮用户文字和最终回答。过滤工具消息、围栏代码块、常见凭据及路径，最多发送 1200 字符和旧标题。过滤可能漏掉敏感内容，处理私密会话前请暂停。
- 标题请求与主对话分别计费。纯确认语、无法识别的会话或无有效问题时跳过。超时、返回异常、标签改变时保留原名。
- `$HERDR_APP_HOME/data/smart-title/` 保存接口地址、环境变量名、会话目录、自动标题归属、开关与最近处理状态，不保存密钥或对话正文。安装时识别旧 Auto Title 标记为自动生成的标题。

## 验证与回退

```sh
python -B -m unittest discover -s mods/smart-title
herdr-app check ~/.config/herdr-app/mods/smart-title
```

在同一个新会话里先讨论串口，再改为讨论文档，等待各轮结束后检查标题。手动改名后应保持不变。

回退时先暂停，再执行 `python -B scripts/smart_title.py --remove`，移除对应钩子并恢复原快捷键。
如果此前禁用了旧 Auto Title 的 Windows 登录任务，需在任务计划程序中重新启用并运行该任务。
