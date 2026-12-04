# Explicit Go-Ahead Execution Guard (`explicit-go-guard`)

通过生命周期 Hook 与全局规则，在复杂或高风险任务中将 Agent 锁定在「方案/讨论态」，待用户发出明确的开工指令后再解锁落盘执行。

## 核心能力
- **复杂度分级**：目标明确的单文件轻修改可直接走单文件快车道；涉及多文件改动、正式文书生成、依赖安装或批处理命令时自动拦截并弹窗请求确认（`force_ask`）。
- **状态隔离与子代理继承**：通过 `PreInvocation` / `PreToolUse` / `PostToolUse` 维护会话状态；派生子代理（含嵌套）自动继承父会话锁定态，方案态下子代理仅可只读调研（违规写盘直接 `deny`）。
- **定时任务豁免**：匹配已注册 `sidecar.json` 定时自动化任务时自动解锁执行态。

## 安装方式
1. 确保本机已安装 Node.js（推荐 Node 18+）。
2. 将本仓库完整复制到 Antigravity 插件真实目录（请勿使用符号链接）：
   - macOS / Linux：`~/.gemini/config/plugins/explicit-go-guard`
   - Windows：`%USERPROFILE%\.gemini\config\plugins\explicit-go-guard`
3. 重启 Antigravity，并在 **Plugins Manager（插件管理）** 中确认已启用 `explicit-go-guard`。

## 常用口令
- **解锁执行态**：`开工`、`开始执行`、`动手`、`按方案执行`、`直接改`
- **切回方案锁定态**：`暂停开工`、`先别开工`、`切回方案`、`先停一下`

## 可选环境变量
- `AGY_ARCHIFY_SCRATCH_ROOT`：自定义方案态允许免锁写入的 Archify 临时草稿根目录，默认为 `~/.gemini/antigravity/scratch`（对应路径下的 `archify-*/*.json|*.md`）。

## 自检测试
在插件根目录运行回归测试（全 8 组用例应返回 `"ok": true`）：

```bash
node tests/verify.mjs
```

## 卸载方式
在 Plugins Manager 中停用插件，或删除上述 `explicit-go-guard` 目录后重启 Antigravity 即可。
