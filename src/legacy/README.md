# src/legacy — 待退役旧实现

这里是被架构重构替代的旧单体内核（原 `src/core`、`src/mcp`、`src/backends`、`src/web`、旧 `src/tools/*.js`、旧 `src/config.js` 与 `src/index.js`），仅作为当前过渡入口和旧测试的兼容运行载体保留。

约定：

- **新代码不要再放进 `src/legacy/`**；领域逻辑去 `src/modules/<模块>/`，端口在 `src/ports/`，运行时适配器在 `src/runtime/` 与 `src/backends/`，新工具层在 `src/tools/{core,definitions}/`，应用装配在 `src/app/`。
- `src/legacy/` 内的相对导入保持隔离（`../core` 等指向本目录内旧实现；兼容 shim 指向新模块时使用 `../../modules/...` 等）。
- 入口脚本 `package.json` 暂时指向 `src/legacy/index.js`；完成组合根/新入口切换后，将删除整个 `src/legacy/` 与相应旧测试。
- 不要把新的工具、预设、感知或地图功能加在这里；对应设计见 `docs/` 下的架构文档。
