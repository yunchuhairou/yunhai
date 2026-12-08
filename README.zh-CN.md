# 云海 Yunhai · 自管理上下文

让模型自己决定：哪些内容必须原样保留，哪些压缩成摘要，哪些直接不再携带。

大多数工具压缩上下文时是一刀切——整段对话揉成一份摘要，你此刻还需要的文件路径和昨天已经收尾的调试日志，被同等程度地模糊掉了。云海先分层，再分别处理。

| 层 | 内容 | 压缩时 |
| --- | --- | --- |
| 🔴 **热** | 最近 N 轮，以及你显式标记的轮次 | **原样保留**：指令、结论、路径、命令、错误原文 |
| 🟡 **温** | 中间的所有轮次 | 压成决策与未完成事项 |
| ⚪ **冷** | 够老且以工具输出为主的轮次，以及显式标记的 | 在进入摘要器**之前**就被剔除 |

判定全是本地结构分析——轮次新旧、单轮大小、工具输出占比。**不额外消耗模型 token**，不多一次往返。唯一新增的开销，是压缩时那一段简短的三层说明。

## 两个版本

同一套引擎，两种接入方式。

| | [`yunhai/`](yunhai/) | [`yunhai-universal/`](yunhai-universal/) |
| --- | --- | --- |
| 面向 | Claude Code | 任意 MCP 客户端，或任意 shell |
| 接入 | 原生钩子：读取实时上下文用量，直接驱动压缩 | MCP 工具 + CLI：读取对话记录文件 |
| 触发 | 300K / 400K 自动，外加每轮结束 | 你或模型主动调用 |
| 额外 | 侧边栏、`/ctx`、`/ctx-now` | `yunhai scan`、`yunhai plan` |

两个版本共用**同一份**核心算法。`yunhai/hooks/tender-core.js` 由 `yunhai-universal/src/tender-core.mjs` 生成：改完源文件跑 `npm run sync`，CI 里跑 `npm run check` 防止两边漂移。

## 安装 · Claude Code

```powershell
claude plugin marketplace add yunchuhairou/yunhai
claude plugin install yunhai@yunhai
```

开发时也可以直接从文件夹加载：

```powershell
claude --plugin-dir ./yunhai
```

之后：

- 侧边栏会打开「上下文」面板，实时显示三段用量
- `/ctx` 查看当前分层
- `/ctx-now [说明]` 本轮结束后立即整理
- 模型获得 `context_tender` 工具，可以自己挑轮次

## 安装 · 其他模型

需要 Node 18+，零依赖。

```powershell
npm install -g yunhai
yunhai-mcp
```

把 MCP 客户端指向 `yunhai-mcp`（stdio），它只暴露一个工具 `yunhai`：

| action | 作用 |
| --- | --- |
| `status` | 三段用量、当前区间，以及可整理的轮次清单 |
| `plan` | 传入 `keep` / `drop` 轮次序号，返回压缩指令 |
| `tune` | 调整阈值 |
| `parse` | 试跑解析器，看看对话记录被读成了什么 |

工具接受 `transcriptPath`（`.json` 或 `.jsonl`），也接受内联 `messages`——客户端能交出历史就用前者，只能给文件就用后者。解析器认得 Claude Code 的 JSONL、OpenAI 的 `content`、Anthropic 的 content blocks。

完全不支持 MCP 的工具，用 CLI：

```powershell
yunhai scan session.jsonl --window 1000000
yunhai plan session.jsonl --keep 0,1 --drop 3,4 --note "保留接口签名"
```

`yunhai plan` 打印的就是那段三层指令，粘进任何模型的压缩提示里即可。

## 阈值

| 设置 | 默认 | 含义 |
| --- | --- | --- |
| `soft` | 300,000 | 只亮灯，不动手 |
| `hard` | 400,000 | 立刻压缩 |
| `postTurn` | 200,000 | 每轮结束后给出处理选项 |
| `hotTurns` | 2 | 最近几轮原样保留 |
| `coldAfter` | 12 | 至少这么老才可能进冷层 |
| `toolShareCold` | 0.6 | 且工具输出占比要超过这个值 |

用 `context_tender` 的 `action=tune` 改，或 `yunhai scan --hot-turns 3`。

## 为什么不干脆全都摘要掉

因为代价不对称。摘要一个已经收尾的轮次，损失一点细节，没有别的。摘要掉那个装着当前任务文件路径和确切报错的轮次，你损失的是任务本身。分层把这个不对称讲清楚了；而把冷层挡在摘要器之外，意味着摘要更短也更锋利，而不是含糊地记着二十条堆栈。

## 目录

```
yunhai/                    Claude Code 插件（钩子 + 面板 + 斜杠命令）
yunhai-universal/          MCP 服务器 + CLI + 核心算法的唯一真源
tools/sync-core.mjs        保证核心算法的两份副本完全一致
```

## 开发

```powershell
npm run test          # 通用核心，14 条
npm run test:plugin   # Claude 插件，6 条，由引擎自己跑
npm run check         # 两份核心不一致就失败
```

MIT 协议，见 [LICENSE](LICENSE)。

---

[English](README.md)
