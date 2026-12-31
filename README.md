<p align="center">
  <img src="./logo.png" alt="CloverRelaunchGuard" width="96" height="96" />
</p>

<h1 align="center">CloverRelaunchGuard</h1>

<p align="center">
  面向 <a href="https://clovernt.github.io/">CloverNT / CloverCore</a> 的 QQNT 内部重启守护插件（纯 JS ESM，零构建，支持热重载）
</p>

---

## 背景

在桌面端使用 `CloverLoader.exe` 启动 QQNT 后，以下场景中 QQNT 会在内部直接按 `process.execPath`（原版 `QQ.exe`）拉起新进程，导致重启后丢失 CloverNT 注入：

- 长时间挂机后的异常/假死自恢复（`electron.app.relaunch`）
- 登录态失效、掉线重登或切换账号（`child_process.spawn`）
- 客户端内重启、热更新重启或直接通过 `shell.openPath` 拉起 `QQ.exe`

**CloverRelaunchGuard** 在主进程自动拦截这些内部重启路径，并将启动目标透明重定向回 `CloverLoader.exe`（通过 `-- <args>` 透传原参数），保证重启后依然保持 CloverNT 注入。

## 功能特性

- **全路径 JS/Electron 重启拦截（5 处 Hook）**：
  - `electron.app.relaunch(options)`
  - `ChildProcess.prototype.spawn`（覆盖 `spawn` / `execFile` / `exec` / `fork`，即使模块在插件加载前已解构引用也能拦截，同时兼容 Windows `cmd.exe /c` 壳调用）
  - `child_process.spawnSync` / `child_process.execFileSync`
  - `electron.shell.openPath`
- **安全兜底**：
  - 仅精确匹配当前宿主 `process.execPath`（`QQ.exe`），自动跳过 Chromium 内部子进程参数（`--type=*` 等）与其它外部程序。
  - 自动根据 `pluginsDir` 推导上级目录的 `CloverLoader.exe`（Linux 为 `CloverLoader`），每次重定向前校验文件存在；若不存在则自动降级放行原版。
  - 支持热卸载/热重载，卸载时完整还原全部 Hook。
- **原生 CloverNT 设置页**：
  - 在 QQ **设置 → CloverNT → CloverRelaunchGuard** 中查看运行状态、拦截计数与最近事件日志，独立控制各项开关与自定义 Loader 路径。
  - 内置**「测试重启」**按钮（二次确认防误点），一键通过 `app.relaunch` 实测重定向效果。

## 安装方法

### 方式一：下载 Release 压缩包（推荐）

1. 前往 [Releases](https://github.com/djkcyl/CloverRelaunchGuard/releases) 下载最新的 `CloverRelaunchGuard-v*.zip`。
2. 解压得到 `CloverRelaunchGuard` 文件夹，将其放入 `<CloverNT 目录>/plugins/` 下，确保目录结构如下：
   ```text
   <CloverNT>/plugins/CloverRelaunchGuard/
   ├── clover.json
   ├── main.js
   ├── renderer.js
   └── logo.png
   ```
3. 打开 QQ **设置 → CloverNT → 插件管理**，点击「重新扫描」，启用 **CloverRelaunchGuard**（或重启 QQ）。

### 方式二：直接克隆源码

由于本插件为原生 ESM 零构建插件，可直接克隆到插件目录：

```bash
git clone https://github.com/djkcyl/CloverRelaunchGuard.git <CloverNT>/plugins/CloverRelaunchGuard
```

## 配置说明

首次加载后会自动生成 `<CloverNT>/config/CloverRelaunchGuard/config.json`，也可直接在 QQ 设置页中修改：

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 总开关 |
| `loaderPath` | `""` | 自定义 `CloverLoader` 路径；留空自动检测 `<pluginsDir>/../CloverLoader.exe` |
| `forwardArgs` | `true` | 是否以 `-- <args>` 方式透传原重启参数给 QQ |
| `stripBackgroundArg` | `false` | 是否剔除 `/background` 静默参数 |
| `hideLoaderWindow` | `true` | 通过 `child_process` 拉起 Loader 时设置 `windowsHide: true` |
| `interceptAppRelaunch` | `true` | 是否拦截 `electron.app.relaunch` |
| `interceptChildProcess` | `true` | 是否拦截 `child_process` 系列重启调用 |
| `interceptShellOpenPath` | `true` | 是否拦截 `electron.shell.openPath` |
| `fileLog` | `true` | 是否将加载与拦截日志写入 `<CloverNT>/data/CloverRelaunchGuard/events.log` |

## 实测验证

1. 打开 QQ **设置 → CloverNT → CloverRelaunchGuard**，确认状态为「守护中」且 `Hooks: 5`、`CloverLoader` 显示「文件存在」。
2. 点击「测试重启」→ 再次点击确认，QQ 会在数秒内通过 `CloverLoader.exe` 重新启动并保持所有 CloverNT 插件在线。
3. 在「最近事件日志」或 `<CloverNT>/data/CloverRelaunchGuard/events.log` 中可看到类似记录：
   ```text
   [INFO] [pid=...] Intercepted app.relaunch -> "D:\CloverNT\CloverLoader.exe" args=["--","--relaunch"]
   [INFO] [pid=...] CloverRelaunchGuard v1.1.0 loaded (hooks=5, ...)
   ```

## 本地单元测试

```bash
node test/relaunch-guard.test.mjs
```

## 许可协议

[MIT](./LICENSE) © 2026 djkcyl
