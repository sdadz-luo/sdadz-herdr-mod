# herdr-team

在 Windows 的普通 Herdr 标签页里由 Codex 委托 Claude Code。命令只在调用期间运行。
任务记录通过 Herdr Core 的共享文档保存，不依赖 MCP、额外数据库、常驻进程或专用布局。

## 安装与更新

使用 Windows Python 3.12 或更新版本，确保 `hc`、`herdr-app`、`claude` 以及
`~/.local/bin` 在 PATH 中。已验证 Herdr App 0.1.21 与 Core 0.1.23。
依赖终端报告的应用身份和状态，执行端应为原生 claude.exe。仅支持本机。

```powershell
python -B -m unittest discover -s tools/herdr-team
python -B tools/herdr-team/install.py
herdr-team --help
```

安装器写入 `~/.local/share/herdr-team`、`~/.local/bin` 的 PowerShell、Git Bash 和
cmd 入口，以及 `~/.agents/skills/herdr-collaboration`、`~/.claude/skills/herdr-execution`
下的技能和回报模板。首次替换前将旧文件按原相对路径备份到
`~/.local/share/herdr-team/original`。更新后重新执行安装器。回滚时核对并恢复对应备份。
安装器不会改全局协作规则、其他工具注册、模型、审批或 Herdr 布局。按需在协作规则里引用这两个技能。
缺少 Python、Core 或应用时停止操作，禁止通过其他通道补发。

## 工作流程

在 Herdr 中启动 Codex，在终端项目根运行。工作目录不同时在子命令前加
`--folder 项目根`。下列委托会实际启动 Claude，需要用户授权。

```powershell
herdr-team init
herdr-team history
$job = herdr-team delegate --task "只读检查 README 的章节，禁止修改、联网和转派" | ConvertFrom-Json
herdr-team wait $job.task_id --since 0 --timeout 30
herdr-team status $job.task_id
herdr-team report $job.task_id
```

- `delegate` 自动生成新任务号，先将正文保存到本机 Core 共享文档，再投递简短领取指令。也可用 `--file` 传入 UTF-8 文件。
  续接加 `--previous 前序号`，要求同一主控、同项目最新任务、已回报且原执行者身份一致。
  工作目录相同的多个 Codex 标签共享项目历史和最新任务指针。
- 首发和续接均由绑定的 Claude 运行 `receive ID --digest 校验值`，校验任务号和正文后读取授权范围。
  校验值随引导消息下发，只用于检查一致性。任务正文会持久保留，勿含敏感信息。
  `--task` 文本仍会出现在短时运行的委托 CLI 参数中，复杂内容推荐使用 `--file`。
- `progress ID 文本` 和 `ask ID 问题` 由 Claude 发送。Codex 用 `send ID 答复` 澄清。
  双方用 `inbox ID --since N` 补读，或 `wait ID --since N` 等待对方。处理后将 N 更新为 last_seq。
  读写按版本号检查冲突。事件订阅每三秒复查一次，只在 wait 期间存在。
- `finish ID --status DONE --summary "摘要"` 提交结果。也可用 `finish ID --file 报告文件`，
  JSON 必填 task_id、status、summary，选填字符串数组 changed_files、checks、blockers。
  状态为 DONE、PARTIAL、BLOCKED 或 FAILED。报告最多 32 KB，仍需独立验收。
- `history` 查看本项目任务号和状态。CLI 重启自动重读。原主控已退出或进程更换时用
  `recover ID` 核验并绑定新主控。无法核实旧终端时拒绝接管。不会恢复已退出模型的上下文。
- 只有对方 idle 时才尝试发送固定提醒，进度仅写文档。忙碌、未关注的 done 和审批中均依靠 wait 或 inbox。
  无后台提醒重试。消息和文档只能作为证据，不能授予执行权限。不要写入凭据。
- sending 或 sealed 表示投递尚未确认，禁止换号重发。missing_report 表示空闲但无报告。
  续接 idle 用 `--if idle`，done 在发送前再次核实身份与轮次，Core 缺少原子 done 条件，仍有竞态。
  运行超时或启动失败要人工核实。执行者所获权限由其宿主决定。
- 每个规范化工作目录使用一份共享文档。接近 Core 单文档 1 MiB 上限时拒绝写入，暂无自动归档。
  文档对同一 Core 内有访问权限的程序可见，工作区分名和身份核验不能阻止其他本地程序直接改写文档。

## 上游

[herdr-swarm-kit](https://github.com/MomoChenisMe/herdr-swarm-kit/blob/19492fa2e1637ff782793ce1f45b3ae29d30de80/swarm/swarm)
采用 MIT 许可。将指定提交的 `swarm/swarm` 单文件以 `swarm.py` 放入独立上游目录，
用仓库的 `scripts/mkpatch.py` 对比该目录与 `tools/herdr-team/core`，
生成 `patches/herdr-team-local.patch`。其余 CLI、安装器、终端适配及测试为本地代码。
