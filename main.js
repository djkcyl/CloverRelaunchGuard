import { definePlugin } from "@clovernt/sdk";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";

const PLUGIN_VERSION = "1.1.0";

const BRIDGE_RPC = {
  GET_STATE: "getState",
  PATCH_CONFIG: "patchConfig",
  CLEAR_LOGS: "clearLogs",
  TEST_RELAUNCH: "testRelaunch"
};

const DEFAULT_CONFIG = {
  enabled: true,
  /** 留空则自动定位 <pluginsDir>/../CloverLoader.exe（Linux 为 CloverLoader） */
  loaderPath: "",
  /** 是否通过 `-- <args>` 把 QQ 原重启参数透传给 CloverLoader */
  forwardArgs: true,
  /** 是否剔除 `/background` 参数（默认保留原参数） */
  stripBackgroundArg: false,
  /** 通过 child_process 拉起 Loader 时隐藏控制台窗口 */
  hideLoaderWindow: true,
  interceptAppRelaunch: true,
  interceptChildProcess: true,
  interceptShellOpenPath: true,
  /** 将加载与拦截记录写入 dataDir/events.log 便于排查 */
  fileLog: true
};

const CHROMIUM_SUBPROCESS_FLAG_RE =
  /^--(?:type|crashpad-handler|mojo-platform-channel-handle|field-trial-handle|service-sandbox-type)=/i;

function normalizePath(p) {
  if (typeof p !== "string") return "";
  const trimmed = p.trim().replace(/^"(.*)"$/, "$1");
  if (!trimmed) return "";
  try {
    const resolved = path.resolve(trimmed);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  } catch {
    return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  }
}

function getNormalizedHostExecPath() {
  return normalizePath(process.execPath);
}

function isHostQQExecutable(candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) return false;
  const host = getNormalizedHostExecPath();
  if (!host) return false;
  return normalizePath(candidate) === host;
}

function isChromiumSubprocessArgs(args) {
  if (!Array.isArray(args)) return false;
  return args.some(
    (arg) => typeof arg === "string" && CHROMIUM_SUBPROCESS_FLAG_RE.test(arg)
  );
}

function resolveLoaderPath(ctx, cfg) {
  if (typeof cfg.loaderPath === "string" && cfg.loaderPath.trim()) {
    return path.resolve(cfg.loaderPath.trim());
  }
  const pluginsDir = ctx.pluginsDir || ctx.env?.pluginsDir || "";
  const exeName =
    process.platform === "win32" ? "CloverLoader.exe" : "CloverLoader";
  if (pluginsDir) {
    return path.resolve(pluginsDir, "..", exeName);
  }
  return "";
}

function buildLoaderArgs(rawArgs, cfg) {
  if (!cfg.forwardArgs || !Array.isArray(rawArgs) || rawArgs.length === 0) {
    return [];
  }
  const cleaned = [];
  for (const item of rawArgs) {
    if (typeof item !== "string" || !item) continue;
    if (cfg.stripBackgroundArg && /^[/\-]background$/i.test(item)) continue;
    cleaned.push(item);
  }
  if (cleaned.length === 0) return [];
  if (cleaned[0] === "--") return cleaned;
  return ["--", ...cleaned];
}

function sanitizeConfigPatch(raw) {
  if (!raw || typeof raw !== "object") return {};
  const next = {};
  const boolKeys = [
    "enabled",
    "forwardArgs",
    "stripBackgroundArg",
    "hideLoaderWindow",
    "interceptAppRelaunch",
    "interceptChildProcess",
    "interceptShellOpenPath",
    "fileLog"
  ];
  for (const key of boolKeys) {
    if (typeof raw[key] === "boolean") {
      next[key] = raw[key];
    }
  }
  if (typeof raw.loaderPath === "string") {
    next.loaderPath = raw.loaderPath.trim();
  }
  return next;
}

function patchMethod(target, prop, wrapperFactory) {
  if (!target) return null;
  const desc = Object.getOwnPropertyDescriptor(target, prop);
  const original = target[prop];
  if (typeof original !== "function") return null;

  const wrapped = wrapperFactory(original);
  try {
    if (!desc || desc.writable) {
      target[prop] = wrapped;
    } else if (desc.configurable) {
      Object.defineProperty(target, prop, {
        ...desc,
        value: wrapped
      });
    } else {
      return null;
    }
  } catch {
    return null;
  }

  return () => {
    try {
      if (target[prop] !== wrapped) return;
      if (!desc) {
        delete target[prop];
      } else if (desc.writable) {
        target[prop] = original;
      } else if (desc.configurable) {
        Object.defineProperty(target, prop, desc);
      }
    } catch {
      // ignore cleanup errors
    }
  };
}

function rewriteCmdStringIfHostQQ(cmdStr, loaderPath, cfg) {
  if (typeof cmdStr !== "string" || !cmdStr.trim()) return null;
  const trimmed = cmdStr.trim();

  let exeToken = "";
  let rest = "";

  if (trimmed.startsWith('"')) {
    const closeIdx = trimmed.indexOf('"', 1);
    if (closeIdx <= 1) return null;
    exeToken = trimmed.slice(1, closeIdx);
    rest = trimmed.slice(closeIdx + 1).trim();
  } else {
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx < 0) {
      exeToken = trimmed;
      rest = "";
    } else {
      exeToken = trimmed.slice(0, spaceIdx);
      rest = trimmed.slice(spaceIdx + 1).trim();
    }
  }

  if (!isHostQQExecutable(exeToken)) return null;
  if (CHROMIUM_SUBPROCESS_FLAG_RE.test(rest)) return null;

  const quotedLoader = `"${loaderPath}"`;
  if (!cfg.forwardArgs || !rest) {
    return quotedLoader;
  }
  if (rest === "--" || rest.startsWith("-- ")) {
    return `${quotedLoader} ${rest}`;
  }
  return `${quotedLoader} -- ${rest}`;
}

function createEventLogger(ctx, getCfg) {
  const logFilePath = ctx.dataDir ? path.join(ctx.dataDir, "events.log") : "";

  const writeLine = (level, message) => {
    try {
      if (ctx.logger && typeof ctx.logger[level] === "function") {
        ctx.logger[level](message);
      }
    } catch {
      // ignore logger errors
    }

    const cfg = getCfg();
    if (!cfg.fileLog || !logFilePath) return;
    try {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      const ts = new Date().toISOString();
      fs.appendFileSync(
        logFilePath,
        `[${ts}] [${level.toUpperCase()}] [pid=${process.pid}] ${message}\n`,
        "utf8"
      );
    } catch {
      // ignore file log errors
    }
  };

  const readRecent = (maxLines = 30) => {
    if (!logFilePath || !fs.existsSync(logFilePath)) return [];
    try {
      const text = fs.readFileSync(logFilePath, "utf8");
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      return lines.slice(-maxLines);
    } catch {
      return [];
    }
  };

  const clear = () => {
    if (!logFilePath) return;
    try {
      if (fs.existsSync(logFilePath)) {
        fs.writeFileSync(logFilePath, "", "utf8");
      }
    } catch {
      // ignore
    }
  };

  return {
    logFilePath,
    info: (msg) => writeLine("info", msg),
    warn: (msg) => writeLine("warn", msg),
    error: (msg) => writeLine("error", msg),
    readRecent,
    clear
  };
}

export default definePlugin({
  onLoad(ctx) {
    const configStore = ctx.config(DEFAULT_CONFIG);
    const getCfg = () => ({ ...DEFAULT_CONFIG, ...configStore.all() });
    const log = createEventLogger(ctx, getCfg);

    if (ctx.env?.mode === "headless") {
      log.info("Headless mode detected, skipping relaunch guard.");
      return;
    }

    const stats = {
      interceptedCount: 0,
      lastIntercept: null
    };

    const recordIntercept = (source, target, args) => {
      stats.interceptedCount += 1;
      stats.lastIntercept = {
        time: new Date().toISOString(),
        source,
        target,
        args: Array.isArray(args) ? args : []
      };
    };

    const cleanups = [];
    const registerCleanup = (fn) => {
      if (typeof fn === "function") cleanups.push(fn);
    };

    const getValidatedLoader = () => {
      const cfg = getCfg();
      const loaderPath = resolveLoaderPath(ctx, cfg);
      if (!loaderPath) {
        log.warn("Cannot resolve CloverLoader path; passing through.");
        return null;
      }
      if (!fs.existsSync(loaderPath)) {
        log.warn(`CloverLoader not found at "${loaderPath}"; passing through.`);
        return null;
      }
      return {
        cfg,
        loaderPath,
        loaderDir: path.dirname(loaderPath),
        normalizedLoader: normalizePath(loaderPath)
      };
    };

    // 1) Hook electron.app.relaunch
    const electronApp = ctx.electron?.app;
    if (electronApp && typeof electronApp.relaunch === "function") {
      const undo = patchMethod(electronApp, "relaunch", (origRelaunch) => {
        return function guardedRelaunch(options) {
          const cfg = getCfg();
          if (!cfg.enabled || !cfg.interceptAppRelaunch) {
            return origRelaunch.call(this, options);
          }

          const hasCustomExec =
            options &&
            typeof options.execPath === "string" &&
            options.execPath.trim().length > 0;
          if (hasCustomExec && !isHostQQExecutable(options.execPath)) {
            return origRelaunch.call(this, options);
          }

          const resolved = getValidatedLoader();
          if (!resolved) {
            return origRelaunch.call(this, options);
          }

          const rawArgs = Array.isArray(options?.args)
            ? options.args
            : process.argv.slice(1);
          if (isChromiumSubprocessArgs(rawArgs)) {
            return origRelaunch.call(this, options);
          }

          const loaderArgs = buildLoaderArgs(rawArgs, resolved.cfg);
          const nextOptions = {
            ...(options && typeof options === "object" ? options : {}),
            execPath: resolved.loaderPath,
            args: loaderArgs
          };

          recordIntercept("app.relaunch", resolved.loaderPath, loaderArgs);
          log.info(
            `Intercepted app.relaunch -> "${resolved.loaderPath}" args=${JSON.stringify(loaderArgs)} (origArgs=${JSON.stringify(rawArgs)})`
          );
          return origRelaunch.call(this, nextOptions);
        };
      });
      if (undo) {
        registerCleanup(undo);
      } else {
        log.warn("Failed to patch electron.app.relaunch.");
      }
    } else {
      log.warn("ctx.electron.app.relaunch is unavailable.");
    }

    // 2) Hook Node child_process
    try {
      const req = createRequire(import.meta.url);
      const cp = req("child_process");

      if (cp?.ChildProcess?.prototype) {
        const undoProtoSpawn = patchMethod(
          cp.ChildProcess.prototype,
          "spawn",
          (origProtoSpawn) => {
            return function guardedProtoSpawn(options) {
              const cfg = getCfg();
              if (!cfg.enabled || !cfg.interceptChildProcess || !options) {
                return origProtoSpawn.call(this, options);
              }

              const file = options.file;
              if (typeof file !== "string" || !file) {
                return origProtoSpawn.call(this, options);
              }

              const resolved = getValidatedLoader();
              if (!resolved) {
                return origProtoSpawn.call(this, options);
              }

              if (normalizePath(file) === resolved.normalizedLoader) {
                return origProtoSpawn.call(this, options);
              }

              if (isHostQQExecutable(file)) {
                const origArgs = Array.isArray(options.args)
                  ? options.args.slice(1)
                  : [];
                if (isChromiumSubprocessArgs(origArgs)) {
                  return origProtoSpawn.call(this, options);
                }

                const loaderArgs = buildLoaderArgs(origArgs, resolved.cfg);
                const nextOptions = {
                  ...options,
                  file: resolved.loaderPath,
                  args: [resolved.loaderPath, ...loaderArgs],
                  cwd: resolved.loaderDir,
                  windowsVerbatimArguments: false,
                  windowsHide: resolved.cfg.hideLoaderWindow
                    ? true
                    : Boolean(options.windowsHide)
                };

                recordIntercept(
                  "ChildProcess.spawn",
                  resolved.loaderPath,
                  loaderArgs
                );
                log.info(
                  `Intercepted ChildProcess.spawn -> "${resolved.loaderPath}" args=${JSON.stringify(loaderArgs)} (origArgs=${JSON.stringify(origArgs)})`
                );
                return origProtoSpawn.call(this, nextOptions);
              }

              if (
                process.platform === "win32" &&
                /cmd(?:\.exe)?$/i.test(path.basename(file)) &&
                Array.isArray(options.args)
              ) {
                const cIdx = options.args.findIndex(
                  (a) => typeof a === "string" && /^\/c$/i.test(a)
                );
                if (cIdx >= 0 && typeof options.args[cIdx + 1] === "string") {
                  const origCmd = options.args[cIdx + 1];
                  const hasOuterQuotes =
                    origCmd.startsWith('"') &&
                    origCmd.endsWith('"') &&
                    origCmd.length > 2;
                  const innerCmd = hasOuterQuotes
                    ? origCmd.slice(1, -1)
                    : origCmd;
                  const rewritten = rewriteCmdStringIfHostQQ(
                    innerCmd,
                    resolved.loaderPath,
                    resolved.cfg
                  );
                  if (rewritten) {
                    const nextArgs = options.args.slice();
                    nextArgs[cIdx + 1] = hasOuterQuotes
                      ? `"${rewritten}"`
                      : rewritten;
                    const nextOptions = {
                      ...options,
                      args: nextArgs,
                      cwd: resolved.loaderDir,
                      windowsHide: resolved.cfg.hideLoaderWindow
                        ? true
                        : Boolean(options.windowsHide)
                    };
                    recordIntercept("cmd.spawn", resolved.loaderPath, [rewritten]);
                    log.info(
                      `Intercepted cmd.exe shell spawn -> ${rewritten} (origCmd=${innerCmd})`
                    );
                    return origProtoSpawn.call(this, nextOptions);
                  }
                }
              }

              return origProtoSpawn.call(this, options);
            };
          }
        );
        if (undoProtoSpawn) registerCleanup(undoProtoSpawn);
      }

      for (const syncMethod of ["spawnSync", "execFileSync"]) {
        if (typeof cp?.[syncMethod] === "function") {
          const undoSync = patchMethod(cp, syncMethod, (origSync) => {
            return function guardedSync(command, args, options) {
              const cfg = getCfg();
              if (
                !cfg.enabled ||
                !cfg.interceptChildProcess ||
                !isHostQQExecutable(command)
              ) {
                return origSync.apply(this, arguments);
              }

              let normalizedArgs = [];
              let normalizedOpts = {};
              if (Array.isArray(args)) {
                normalizedArgs = args;
                normalizedOpts =
                  options && typeof options === "object" ? options : {};
              } else if (args && typeof args === "object") {
                normalizedOpts = args;
              }

              if (isChromiumSubprocessArgs(normalizedArgs)) {
                return origSync.apply(this, arguments);
              }

              const resolved = getValidatedLoader();
              if (!resolved) {
                return origSync.apply(this, arguments);
              }

              const loaderArgs = buildLoaderArgs(normalizedArgs, resolved.cfg);
              const nextOpts = {
                ...normalizedOpts,
                cwd: resolved.loaderDir,
                windowsHide: resolved.cfg.hideLoaderWindow
                  ? true
                  : Boolean(normalizedOpts.windowsHide)
              };

              recordIntercept(
                `child_process.${syncMethod}`,
                resolved.loaderPath,
                loaderArgs
              );
              log.info(
                `Intercepted child_process.${syncMethod} -> "${resolved.loaderPath}" args=${JSON.stringify(loaderArgs)}`
              );
              return origSync.call(
                this,
                resolved.loaderPath,
                loaderArgs,
                nextOpts
              );
            };
          });
          if (undoSync) registerCleanup(undoSync);
        }
      }
    } catch (err) {
      log.error(`Failed to hook child_process: ${String(err)}`);
    }

    // 3) Hook electron.shell.openPath
    const electronShell = ctx.electron?.shell;
    if (electronShell && typeof electronShell.openPath === "function") {
      const undoOpenPath = patchMethod(
        electronShell,
        "openPath",
        (origOpenPath) => {
          return function guardedOpenPath(targetPath) {
            const cfg = getCfg();
            if (
              !cfg.enabled ||
              !cfg.interceptShellOpenPath ||
              !isHostQQExecutable(targetPath)
            ) {
              return origOpenPath.call(this, targetPath);
            }
            const resolved = getValidatedLoader();
            if (!resolved) {
              return origOpenPath.call(this, targetPath);
            }
            recordIntercept("shell.openPath", resolved.loaderPath, []);
            log.info(
              `Intercepted shell.openPath -> "${resolved.loaderPath}"`
            );
            return origOpenPath.call(this, resolved.loaderPath);
          };
        }
      );
      if (undoOpenPath) registerCleanup(undoOpenPath);
    }

    const hookCount = cleanups.length;

    const buildState = () => {
      const cfg = getCfg();
      const loaderPath = resolveLoaderPath(ctx, cfg);
      const loaderExists = Boolean(loaderPath && fs.existsSync(loaderPath));
      return {
        version: PLUGIN_VERSION,
        pid: process.pid,
        hostExecPath: process.execPath,
        loaderPath,
        loaderExists,
        hookCount,
        interceptedCount: stats.interceptedCount,
        lastIntercept: stats.lastIntercept,
        logFilePath: log.logFilePath,
        config: cfg,
        recentLogs: log.readRecent(30)
      };
    };

    // 4) Expose Bridge RPCs for Settings UI
    const rpcNames = [];
    const registerRpc = (name, handler) => {
      if (!ctx.bridge || typeof ctx.bridge.handle !== "function") return;
      ctx.bridge.handle(name, handler, { exposure: "renderer" });
      rpcNames.push(name);
    };

    registerRpc(BRIDGE_RPC.GET_STATE, () => buildState());

    registerRpc(BRIDGE_RPC.PATCH_CONFIG, (partial) => {
      const clean = sanitizeConfigPatch(partial);
      if (Object.keys(clean).length > 0) {
        configStore.patch(clean);
        log.info(`Config updated: ${JSON.stringify(clean)}`);
      }
      return buildState();
    });

    registerRpc(BRIDGE_RPC.CLEAR_LOGS, () => {
      log.clear();
      return buildState();
    });

    registerRpc(BRIDGE_RPC.TEST_RELAUNCH, () => {
      const cfg = getCfg();
      if (!cfg.enabled || !cfg.interceptAppRelaunch) {
        return {
          ok: false,
          error: "请先开启总开关与 app.relaunch 拦截后再测试"
        };
      }
      const resolved = getValidatedLoader();
      if (!resolved) {
        return {
          ok: false,
          error: "未找到有效的 CloverLoader 可执行文件"
        };
      }
      if (!electronApp || typeof electronApp.relaunch !== "function") {
        return {
          ok: false,
          error: "electron.app.relaunch 不可用"
        };
      }
      log.info("Manual test relaunch requested from settings UI.");
      ctx.setTimeout(() => {
        try {
          electronApp.relaunch({ args: ["--relaunch"] });
          electronApp.exit(0);
        } catch (err) {
          log.error(`Test relaunch failed: ${String(err)}`);
        }
      }, 150);
      return { ok: true, loaderPath: resolved.loaderPath };
    });

    ctx.onUnload(() => {
      for (const rpcName of rpcNames) {
        try {
          ctx.bridge?.unhandle?.(rpcName);
        } catch {
          // ignore
        }
      }
      for (let i = cleanups.length - 1; i >= 0; i--) {
        try {
          cleanups[i]();
        } catch {
          // ignore
        }
      }
      log.info(`CloverRelaunchGuard v${PLUGIN_VERSION} unloaded.`);
    });

    const initialLoader = resolveLoaderPath(ctx, getCfg());
    log.info(
      `CloverRelaunchGuard v${PLUGIN_VERSION} loaded (hooks=${hookCount}, host="${process.execPath}", loader="${initialLoader}", exists=${Boolean(initialLoader && fs.existsSync(initialLoader))})`
    );
  }
});
