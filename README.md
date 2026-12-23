# Ngwg Core

Ngwg Core is the Bun based TypeScript engine for configuration, themes, plugins, the build pipeline, rendering, and the development server. It has no npm runtime dependencies; the CLI is provided by [Ngwg-cli](https://github.com/Ngwgers/Ngwg-cli).

## API

The public entry point is `src/index.ts`:

```ts
import { build } from "./src/index.ts";
const engine = await build("/absolute/path/to/site");
console.log(engine.state?.data.posts.length);
```

Core does not provide official plugins, themes, or an installer. Embedders inject `defaultPlugins`, `defaultTheme`, and `pluginScript` when needed. `buildSiteData(...)` and helper `buildData` hooks are asynchronous.

## Development

Run workspace tests with `bun test tests/` or `fish tests/run-tests.fish`. See the [Core development guide](https://github.com/Ngwgers/Ngwg-docs/blob/main/core-development.md), [plugin protocol](https://github.com/Ngwgers/Ngwg-docs/blob/main/plugin-protocol.md), and [configuration guide](https://github.com/Ngwgers/Ngwg-docs/blob/main/configuration.md).

## License

[GPL-3.0](LICENSE)
