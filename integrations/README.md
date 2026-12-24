# integrations/

面向外部入口/宿主（如 DeepSeek Harness）的集成代码，与主服务运行时代码分开维护。

| 目录 | 状态 | 说明 |
| --- | --- | --- |
| [dsh-companion-plugin](dsh-companion-plugin/README.md) | 重写中 | DSH 双层入口（Chat + Worker）插件；按 [docs/dsh-layered-integration.md](../docs/dsh-layered-integration.md) 迁移到新的上下文/工具/地图接口，不再保留 `mc_companion` 等旧业务工具 |
| [companion-bridge](companion-bridge/README.md) | 共享 SDK | 跨宿主陪伴模式桥接 SDK；DSH 插件内嵌一份同步副本，旧协议随插件重写逐步淘汰 |

约定：

- 集成代码只作为入口/适配层，不复制 `src/modules/` 中的领域逻辑；
- 旧版服务进程入口已归档到 `src/legacy/`，新插件应直接对接新架构的 HTTP/SSE 与 MCP 工具面（见 [docs/dsh-layered-integration.md](../docs/dsh-layered-integration.md)）。
