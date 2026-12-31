import assert from "assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createRequire, register } from "module";
import { fileURLToPath, pathToFileURL } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// Provide minimal in-memory stub for `@clovernt/sdk` during standalone Node tests
register(
  "data:text/javascript," +
    encodeURIComponent(`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === "@clovernt/sdk") {
          return {
            url: "data:text/javascript," + encodeURIComponent("export function definePlugin(p){return p;} export function defineRendererPlugin(p){return p;}"),
            shortCircuit: true
          };
        }
        return nextResolve(specifier, context);
      }
    `)
);

const require = createRequire(import.meta.url);
const cp = require("child_process");
// Destructure spawn BEFORE plugin loads (simulating pre-imported modules)
const { spawn: preDestructuredSpawn } = cp;

const origProtoSpawn = cp.ChildProcess.prototype.spawn;
const origSpawnSync = cp.spawnSync;
const origExecFileSync = cp.execFileSync;

const protoCalls = [];
const syncCalls = [];
const relaunchCalls = [];
const openPathCalls = [];

cp.ChildProcess.prototype.spawn = function mockNativeSpawn(options) {
  protoCalls.push(options);
  return 0;
};
cp.spawnSync = function mockSpawnSync(cmd, args, opts) {
  syncCalls.push({ cmd, args, opts });
  return { status: 0 };
};

const { default: plugin } = await import(
  pathToFileURL(path.join(repoRoot, "main.js")).href
);

// Create temporary CloverNT-like directory with a dummy CloverLoader binary
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clover-rg-test-"));
const tmpPluginsDir = path.join(tmpRoot, "plugins");
const tmpDataDir = path.join(tmpRoot, "data");
const exeName = process.platform === "win32" ? "CloverLoader.exe" : "CloverLoader";
const expectedLoader = path.join(tmpRoot, exeName);
fs.mkdirSync(tmpPluginsDir, { recursive: true });
fs.mkdirSync(tmpDataDir, { recursive: true });
fs.writeFileSync(expectedLoader, "dummy");

let unloadFn = null;
const mockElectron = {
  app: {
    relaunch(opts) {
      relaunchCalls.push(opts);
    }
  },
  shell: {
    openPath(p) {
      openPathCalls.push(p);
      return Promise.resolve("");
    }
  }
};
const origRelaunch = mockElectron.app.relaunch;
const origOpenPath = mockElectron.shell.openPath;

const rpcHandlers = new Map();
const mockCtx = {
  name: "CloverRelaunchGuard",
  pluginsDir: tmpPluginsDir,
  dataDir: tmpDataDir,
  env: { mode: "desktop", pluginsDir: tmpPluginsDir },
  electron: mockElectron,
  logger: { info() {}, warn() {}, error() {} },
  bridge: {
    handle(name, fn) {
      rpcHandlers.set(name, fn);
    },
    unhandle(name) {
      rpcHandlers.delete(name);
    }
  },
  config(defaults) {
    let data = { ...defaults };
    return {
      all: () => data,
      get: (k, fb) => (k in data ? data[k] : fb),
      set: (k, v) => {
        data[k] = v;
      },
      patch: (p) => {
        data = { ...data, ...p };
      }
    };
  },
  setTimeout,
  onUnload(fn) {
    unloadFn = fn;
    return () => {};
  }
};

plugin.onLoad(mockCtx);

// 1. app.relaunch with --relaunch
mockElectron.app.relaunch({ args: ["--relaunch"] });
assert.equal(relaunchCalls.length, 1);
assert.equal(relaunchCalls[0].execPath, expectedLoader);
assert.deepEqual(relaunchCalls[0].args, ["--", "--relaunch"]);

// 2. app.relaunch with non-host execPath must NOT be intercepted
mockElectron.app.relaunch({ execPath: "/non-host/other-app", args: ["a"] });
assert.equal(relaunchCalls.length, 2);
assert.equal(relaunchCalls[1].execPath, "/non-host/other-app");

// 3. pre-destructured spawn(process.execPath, ['--relaunch'])
preDestructuredSpawn(process.execPath, ["--relaunch"], { detached: true });
assert.equal(protoCalls.length, 1);
assert.equal(protoCalls[0].file, expectedLoader);
assert.deepEqual(protoCalls[0].args, [expectedLoader, "--", "--relaunch"]);
assert.equal(protoCalls[0].cwd, tmpRoot);
assert.equal(protoCalls[0].windowsHide, true);
assert.equal(protoCalls[0].windowsVerbatimArguments, false);

// 4. Chromium internal subprocess flag must NOT be intercepted
preDestructuredSpawn(process.execPath, ["--type=gpu-process", "--foo"]);
assert.equal(protoCalls.length, 2);
assert.equal(protoCalls[1].file, process.execPath);

// 5. spawnSync targeting host executable
cp.spawnSync(process.execPath, ["/background"]);
assert.equal(syncCalls.length, 1);
assert.equal(syncCalls[0].cmd, expectedLoader);
assert.deepEqual(syncCalls[0].args, ["--", "/background"]);
assert.equal(syncCalls[0].opts.cwd, tmpRoot);

// 6. shell.openPath targeting host executable vs unrelated file
await mockElectron.shell.openPath(process.execPath);
await mockElectron.shell.openPath(path.join(tmpRoot, "other.txt"));
assert.deepEqual(openPathCalls, [expectedLoader, path.join(tmpRoot, "other.txt")]);

// 7. Bridge RPC getState & patchConfig
const state = rpcHandlers.get("getState")();
assert.equal(state.version, "1.1.0");
assert.equal(state.loaderExists, true);
assert.equal(state.interceptedCount, 4);

// 8. onUnload cleanly restores hooks and unhandles RPCs
unloadFn();
assert.equal(mockElectron.app.relaunch, origRelaunch);
assert.equal(mockElectron.shell.openPath, origOpenPath);
assert.equal(rpcHandlers.size, 0);

// Restore prototypes & clean temp dir
cp.ChildProcess.prototype.spawn = origProtoSpawn;
cp.spawnSync = origSpawnSync;
cp.execFileSync = origExecFileSync;
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log("All CloverRelaunchGuard tests passed!");
