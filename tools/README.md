# tools/

独立辅助工具目录，不属于 MinecraftAgentMux 运行时代码，也不被主项目的依赖/构建/TypeScript 配置收录。

> 说明：这里的“工具”指独立命令行辅助程序；项目对 AI Agent 暴露的 MCP 工具面（21 个静态工具 + `mc_<category>` 领域入口）见 [docs/tools.md](../docs/tools.md)。本目录不是 MCP 工具定义位置。

| 目录 | 用途 |
| --- | --- |
| [yxsj-panel-cli](yxsj-panel-cli/README.md) | 游戏面板（YxSJCloud）的独立命令行工具；有自己的 `package.json`、测试与本地凭据配置（凭据文件被 gitignore，不入库） |

约定：

- 新的独立工具放 `tools/<tool-name>/`，自带 `README.md`、依赖清单与 `.gitignore`；
- 不要把运行期产物、凭据、日志提交到仓库；
- 主项目运行时代码在 `src/`，已迁移的新模块在 `src/modules/`，旧版待退役实现集中在 `src/legacy/`（详见 [docs/architecture-redesign.md](../docs/architecture-redesign.md)）。
