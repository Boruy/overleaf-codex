# Overleaf Codex

Overleaf Codex 通过浏览器用户脚本和本机 Codex 桥接，在 Overleaf 编辑器中提供项目与对话侧栏、文档编辑、运行状态与可用的推理摘要。它支持调用已启用的本机 Codex 技能、附加文件和下载生成的文件。

## 安装

1. 安装 Python 3.9 或更高版本，在本机安装并登录 Codex。Windows 上桥接使用 `codex.exe`。
2. 在 Tampermonkey 中安装 [overleaf-codex.user.js](outputs/overleaf-codex.user.js)。
3. 在仓库目录运行以下命令。保持桥接窗口打开。

   ```powershell
   python -B -X utf8 outputs/overleaf_codex_bridge.py
   ```

4. 打开 Overleaf 项目，在 Codex 面板点击 **配对本机 Codex**，输入桥接窗口显示的配对码。

若 Codex 可执行文件不在 PATH 中，请用 `--codex` 指定完整路径。可以用 `--codex-project` 指定本机项目的绝对路径，以使用该项目的 Codex 记忆和技能。

## 载入桌面 Codex 项目

在左侧点 **载入桌面项目**，从本机 Codex 项目中选择一个，再点 **载入**。0.7.0 支持本机项目的普通和归档对话。打开对话会读取近期消息，点 **加载更早消息** 可以继续查看历史。**项目记忆** 会显示该工作区已保存的 Codex 记忆，并在打开项目和发消息时读取最新内容。

在载入的对话里发消息时，桥接会建立一条 Overleaf 会话，带入桌面对话的可见消息。此功能需要 App Server 支持项目列表和对话历史接口。

## 使用

在对话输入区选择 **技能** 或添加附件。每轮最多 8 个附件，合计 8 MiB。生成的文件可以从对话下载，单个文件上限 16 MiB。

桥接监听 `127.0.0.1:18765`。Codex 运行时沿用本机账号和已启用的 Codex 记忆配置。普通 ChatGPT 账号的云端记忆与本机 Codex 记忆分开管理。

## 本地检查

```powershell
node --check outputs/overleaf-codex.user.js
node work/smoke_native_userscript.cjs
python -B -X utf8 work/smoke_native_bridge.py
```
