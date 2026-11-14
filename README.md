# Ngwg-core

Ngwg 的 TypeScript 引擎库，由 Bun 直接运行，Core 自身没有 npm 运行时依赖。
负责配置、主题与插件加载、事件管线、数据整理、渲染任务和开发服务；命令入口在
[Ngwg-cli](https://github.com/Ngwgers/Ngwg-cli)。

## 使用

公共入口是 `src/index.ts`：

```ts
import { build } from "./src/index.ts";

// 站点须事先配置可用的主题和插件，或通过第二个参数注入默认组件。
const engine = await build("/absolute/path/to/site");
console.log(engine.state?.data.posts.length);
```

直接嵌入 Core 不会自动获得 CLI 的官方默认插件、主题或插件安装脚本。可用
`defaultPlugins`、`defaultTheme`、`pluginScript` 显式注入；本地检出示例和完整行为见
[Core 开发文档](https://github.com/Ngwgers/Ngwg-docs/blob/main/core-development.md)。

`buildSiteData(...)` 是异步 API，直接调用须使用 `await`。helper 的 `buildData` 可返回
对象或 Promise，Core 按插件顺序等待并合并结果，再开始部署。

## 开发

Core 的测试位于多仓库工作区的 `tests/`。在工作区根目录运行 `bun test tests/` 或
`fish tests/run-tests.fish`；后者包含需要监听本地端口的 CLI e2e。

- [插件协议](https://github.com/Ngwgers/Ngwg-docs/blob/main/plugin-protocol.md)
- [事件与信任](https://github.com/Ngwgers/Ngwg-docs/blob/main/events-and-trust.md)
- [配置说明](https://github.com/Ngwgers/Ngwg-docs/blob/main/configuration.md)

## 许可证

[GNU General Public License v3.0 (GPL-3.0)](LICENSE)。
