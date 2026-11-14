# Ngwg-core

This repository contains the core of Ngwg.

Document: [Ngwg-docs](https://github.com/Ngwgers/Ngwg-docs/blob/main/core-development.md)。

`buildSiteData(...)` is asynchronous: use `await buildSiteData(...)` when
calling this public API directly. Helper `buildData` hooks may return a value
or a Promise; Core waits for each hook in plugin order before deploying.

This project is licensed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE).

