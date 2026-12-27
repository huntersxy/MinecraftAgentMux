# integrations/

面向外部入口/宿主（如 DeepSeek Harness）的集成代码，与主服务运行时代码分开维护。

| 目录 | 状态 | 说明 |
| --- | --- | --- |
| [dsh-companion-plugin](dsh-companion-plugin/README.md) | 现行 | DSH 双层入口（Chat + Worker）插件；对接上下文、工具与地图接口 |
| [codex-plugin](codex-plugin/README.md) | 本地实验 | Codex App Server Chat layer，复用 DSH SSE 客户端，以独立线程接收游戏聊天和回复 |

约定：

- 集成代码只作为入口/适配层，不复制 `src/modules/` 中的领域逻辑；
- 插件直接对接 HTTP/SSE 与 MCP 工具面（见 [docs/dsh-layered-integration.md](../docs/dsh-layered-integration.md)）。
