import { defineRendererPlugin } from "@clovernt/sdk";
import { bridge, ui } from "clover:renderer";

const PLUGIN_NAME = "CloverRelaunchGuard";

const BRIDGE_RPC = {
  GET_STATE: "getState",
  PATCH_CONFIG: "patchConfig",
  CLEAR_LOGS: "clearLogs",
  TEST_RELAUNCH: "testRelaunch"
};

function createLogBox(lines) {
  const pre = document.createElement("pre");
  pre.style.cssText = [
    "margin: 0",
    "padding: 10px 12px",
    "max-height: 220px",
    "overflow: auto",
    "border-radius: 6px",
    "font-size: 12px",
    "line-height: 1.5",
    "white-space: pre-wrap",
    "word-break: break-all",
    "font-family: ui-monospace, SFMono-Regular, Consolas, monospace",
    "background: var(--fill_light_primary, rgba(128, 128, 128, 0.1))",
    "color: var(--text_primary, inherit)",
    "border: 1px solid var(--border_standard, rgba(128, 128, 128, 0.2))"
  ].join(";");
  pre.textContent =
    Array.isArray(lines) && lines.length > 0
      ? lines.join("\n")
      : "暂无日志记录";
  return pre;
}

export default defineRendererPlugin({
  onLoad(ctx) {
    const pluginBridge = bridge.plugin(PLUGIN_NAME);
    const c = ui.components;

    const unregister = ui.registerSettingsPage({
      id: `${PLUGIN_NAME}:settings`,
      plugin: PLUGIN_NAME,
      title: PLUGIN_NAME,
      description:
        "拦截 QQNT 内部重启（app.relaunch / child_process / shell.openPath）并重定向至 CloverLoader.exe，防止掉注入",
      placement: "panel",
      order: 20,
      async render(container) {
        let disposed = false;
        let state = null;
        let loaderInputDraft = "";
        let confirmArmed = false;
        let confirmTimer = null;

        const clearConfirm = () => {
          confirmArmed = false;
          if (confirmTimer) {
            clearTimeout(confirmTimer);
            confirmTimer = null;
          }
        };

        const loadState = async () => {
          try {
            state = await pluginBridge.call(BRIDGE_RPC.GET_STATE);
            loaderInputDraft = state?.config?.loaderPath ?? "";
          } catch (err) {
            ctx.logger?.error?.(
              `Failed to fetch CloverRelaunchGuard state: ${String(err)}`
            );
          }
        };

        const patchConfig = async (partial, toastMsg) => {
          try {
            state = await pluginBridge.call(BRIDGE_RPC.PATCH_CONFIG, partial);
            loaderInputDraft = state?.config?.loaderPath ?? "";
            if (toastMsg) ui.toast(toastMsg, "success", 1600);
            if (!disposed) renderContent();
          } catch (err) {
            ui.toast(`保存失败: ${String(err)}`, "error", 2400);
          }
        };

        const renderContent = () => {
          if (disposed) return;
          container.innerHTML = "";

          if (!state) {
            container.appendChild(
              c.alert({
                tone: "error",
                text: "无法读取 CloverRelaunchGuard 主进程状态，请尝试在插件管理中热重载该插件。"
              })
            );
            return;
          }

          const cfg = state.config;
          const nodes = [];

          if (!state.loaderExists) {
            nodes.push(
              c.alert({
                tone: "warn",
                text: `未找到 CloverLoader 文件（当前路径：${state.loaderPath || "空"}）。拦截已自动降级放行，请检查下方自定义路径设置。`
              })
            );
          }

          const lastText = state.lastIntercept
            ? `${state.lastIntercept.time} [${state.lastIntercept.source}] -> ${state.lastIntercept.target}`
            : "本次运行尚未触发拦截";

          // 1. 运行状态
          nodes.push(
            c.group("运行状态", [
              c.row({
                title: [
                  "守护状态",
                  c.tag(`v${state.version}`, "blue"),
                  c.tag(`Hooks: ${state.hookCount}`, "grey")
                ],
                tip: `当前 QQ 进程 PID ${state.pid}`,
                tail: c.tag(
                  cfg.enabled && state.loaderExists
                    ? "守护中"
                    : cfg.enabled
                      ? "Loader 缺失"
                      : "已停用",
                  cfg.enabled && state.loaderExists
                    ? "ok"
                    : cfg.enabled
                      ? "warn"
                      : "grey"
                )
              }),
              c.row({
                title: "宿主 QQ 路径",
                tip: state.hostExecPath || "未知",
                wrapTip: true
              }),
              c.row({
                title: "目标 CloverLoader",
                tip: state.loaderPath || "未检测到",
                wrapTip: true,
                tail: c.tag(
                  state.loaderExists ? "文件存在" : "未找到",
                  state.loaderExists ? "ok" : "error"
                )
              }),
              c.row({
                title: "本次拦截统计",
                tip: lastText,
                wrapTip: true,
                tail: c.tag(`已拦截 ${state.interceptedCount} 次`, "blue")
              })
            ])
          );

          // 2. 拦截配置
          const disabledSub = !cfg.enabled;
          const pathInput = c.input({
            value: loaderInputDraft,
            placeholder: "留空自动检测插件目录上级 CloverLoader.exe",
            width: "260px",
            onChange: (val) => {
              loaderInputDraft = val;
            }
          });

          nodes.push(
            c.group("拦截配置", [
              c.row({
                title: "启用重启守护",
                tip: "关闭后所有重启调用直接放行给原版 QQ.exe",
                tail: c.toggle({
                  checked: cfg.enabled,
                  onChange: (checked) =>
                    void patchConfig(
                      { enabled: checked },
                      checked ? "已启用重启守护" : "已停用重启守护"
                    )
                })
              }),
              c.row({
                title: "拦截 electron.app.relaunch",
                tip: "覆盖异常恢复、热更重启等 Electron 原生重启调用",
                disabled: disabledSub,
                tail: c.toggle({
                  checked: cfg.interceptAppRelaunch,
                  disabled: disabledSub,
                  onChange: (checked) =>
                    void patchConfig({ interceptAppRelaunch: checked })
                })
              }),
              c.row({
                title: "拦截 child_process 重启",
                tip: "在 ChildProcess 原型层拦截 spawn / execFile / exec / spawnSync（覆盖掉线重登与多开实例）",
                disabled: disabledSub,
                tail: c.toggle({
                  checked: cfg.interceptChildProcess,
                  disabled: disabledSub,
                  onChange: (checked) =>
                    void patchConfig({ interceptChildProcess: checked })
                })
              }),
              c.row({
                title: "拦截 shell.openPath",
                tip: "兜底拦截直接通过系统外壳打开 QQ.exe 的调用",
                disabled: disabledSub,
                tail: c.toggle({
                  checked: cfg.interceptShellOpenPath,
                  disabled: disabledSub,
                  onChange: (checked) =>
                    void patchConfig({ interceptShellOpenPath: checked })
                })
              }),
              c.row({
                title: "透传原启动参数",
                tip: "以 `-- <原参数>` 方式传给 CloverLoader，保留 `--relaunch` 等参数",
                disabled: disabledSub,
                tail: c.toggle({
                  checked: cfg.forwardArgs,
                  disabled: disabledSub,
                  onChange: (checked) =>
                    void patchConfig({ forwardArgs: checked })
                })
              }),
              c.row({
                title: "隐藏 Loader 控制台黑窗",
                tip: "通过 child_process 拉起 CloverLoader 时设置 windowsHide",
                disabled: disabledSub,
                tail: c.toggle({
                  checked: cfg.hideLoaderWindow,
                  disabled: disabledSub,
                  onChange: (checked) =>
                    void patchConfig({ hideLoaderWindow: checked })
                })
              }),
              c.row({
                title: "剔除 /background 静默参数",
                tip: "开启后即使原重启携带 /background 也会正常弹出主窗口",
                disabled: disabledSub || !cfg.forwardArgs,
                tail: c.toggle({
                  checked: cfg.stripBackgroundArg,
                  disabled: disabledSub || !cfg.forwardArgs,
                  onChange: (checked) =>
                    void patchConfig({ stripBackgroundArg: checked })
                })
              }),
              c.row({
                title: "自定义 CloverLoader 路径",
                tip: "留空则自动根据插件目录推断",
                tail: [
                  pathInput,
                  c.button("保存", {
                    variant: "primary",
                    onClick: () =>
                      void patchConfig(
                        { loaderPath: loaderInputDraft },
                        "已保存 Loader 路径"
                      )
                  })
                ]
              })
            ])
          );

          // 3. 验证与日志
          const logBox = createLogBox(state.recentLogs);
          const logWrap = document.createElement("div");
          logWrap.style.padding = "8px 14px 12px";
          logWrap.appendChild(logBox);

          nodes.push(
            c.group(
              "实测与日志",
              [
                c.row({
                  title: "实测走 CloverLoader 重启",
                  tip: "调用 Electron 原生 app.relaunch({ args: ['--relaunch'] }) 验证拦截是否生效（会重启当前 QQ）",
                  wrapTip: true,
                  tail: c.button(
                    confirmArmed ? "再次点击确认重启 QQ" : "测试重启",
                    {
                      variant: confirmArmed ? "primary" : "secondary",
                      disabled: !cfg.enabled || !state.loaderExists,
                      onClick: async () => {
                        if (!confirmArmed) {
                          confirmArmed = true;
                          confirmTimer = setTimeout(() => {
                            confirmArmed = false;
                            if (!disposed) renderContent();
                          }, 5000);
                          renderContent();
                          return;
                        }
                        clearConfirm();
                        try {
                          const res = await pluginBridge.call(
                            BRIDGE_RPC.TEST_RELAUNCH
                          );
                          if (res?.ok) {
                            ui.toast(
                              "正在通过 CloverLoader 重启 QQ...",
                              "info",
                              2000
                            );
                          } else {
                            ui.toast(
                              res?.error || "测试重启失败",
                              "error",
                              2500
                            );
                          }
                        } catch (err) {
                          ui.toast(`调用失败: ${String(err)}`, "error", 2500);
                        }
                      }
                    }
                  )
                }),
                c.row({
                  title: "最近事件日志",
                  tip: state.logFilePath || "events.log",
                  wrapTip: true,
                  tail: [
                    c.button("刷新", {
                      variant: "secondary",
                      onClick: async () => {
                        await loadState();
                        renderContent();
                        ui.toast("日志已刷新", "info", 1200);
                      }
                    }),
                    c.button("清空", {
                      variant: "secondary",
                      onClick: async () => {
                        try {
                          state = await pluginBridge.call(
                            BRIDGE_RPC.CLEAR_LOGS
                          );
                          renderContent();
                          ui.toast("日志已清空", "success", 1200);
                        } catch (err) {
                          ui.toast(`清空失败: ${String(err)}`, "error", 2000);
                        }
                      }
                    })
                  ]
                }),
                logWrap
              ]
            )
          );

          for (const node of nodes) {
            container.appendChild(node);
          }
        };

        await loadState();
        if (!disposed) renderContent();

        return () => {
          disposed = true;
          clearConfirm();
        };
      }
    });

    ctx.onUnload(() => {
      try {
        unregister();
      } catch {
        // ignore
      }
    });
  }
});
