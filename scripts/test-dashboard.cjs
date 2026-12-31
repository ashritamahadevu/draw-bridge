const esbuild = require("esbuild");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
esbuild.buildSync({
  entryPoints: { "dashboard.test": "test/dashboard.test.ts", "recall.test": "test/recall.test.ts", "interview.test": "test/interview.test.ts", "license.test": "test/license.test.ts", "checkName.test": "test/checkName.test.ts" },
  bundle: true, platform: "node", target: "node22", format: "cjs", outdir: "dist",
  outExtension: { ".js": ".cjs" },
  alias: { vscode: path.resolve("test/network/vscodeStub.ts") },
});
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-force-exit", "dist/dashboard.test.cjs", "dist/recall.test.cjs", "dist/interview.test.cjs", "dist/license.test.cjs", "dist/checkName.test.cjs"], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
