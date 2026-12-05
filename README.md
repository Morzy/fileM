# FileM

Windows 文件索引与搜索桌面应用，使用 Electron、React 和本地 SQLite。
文件信息保存在本机，运行时不需要数据库服务器或网络连接。

## 开发与验证

- 安装依赖：`npm install`（自动为 Electron 重建 SQLite 原生模块）。
- 开发启动：`npm run dev`，Windows 使用 `npm run dev:win`。
- 类型检查：`npm run typecheck`。
- 构建：`npm run build`。
- 集成测试及 10 万条数据验证：`npm test`。测试使用 Electron 的 Node 运行时，避免原生模块 ABI 不匹配。

## Windows 交付

在 Windows 上执行 `npm run package:win`，产物位于 `dist-win/`，包含安装版和便携版 EXE。
SQLite 为原生模块，建议在 Windows 上构建和验证 Windows 安装包。

安装后从桌面快捷方式或 `FileM.exe` 启动。安装版的数据位于 EXE 同级的
`data/files.sqlite`；便携版使用便携 EXE 所在目录；开发模式使用项目内的 `data/`。
默认选择当前用户安装。自选安装目录必须可写，程序不会自动切换到其他数据目录。

升级和卸载会保留 `data/` 及 `config.json`；当前版本无需配置文件。
需要删除全部索引时，可在退出应用后手动删除保留的数据目录。
备份时先退出应用，再复制整个 `data/` 目录。

旧 PostgreSQL 索引需要重新扫描建立。重复扫描更新已有路径，暂不自动删除磁盘上已不存在的文件；
取消扫描保留已提交批次，丢弃不足一批的未提交记录。扫描历史仅在当前页面会话中显示。

发布前在 Windows 上验证：安装和快捷方式启动、离线扫描搜索、中文路径、
便携版的数据位置、同目录覆盖升级和卸载后的数据保留、无写入权限时的错误提示。
