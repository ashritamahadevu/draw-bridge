const esbuild = require("esbuild");
const { assertDashboardRuntime } = require("./check-dashboard-runtime.cjs");
const fs = require("node:fs");
esbuild.buildSync({
  entryPoints: ["desktop/backend/cli.ts"], bundle: true, platform: "node", target: "node22",
  format: "cjs", outfile: "dist/dashboard-backend.cjs", sourcemap: true,
  banner: { js: "(" + assertDashboardRuntime.toString() + ")();" },
});
fs.mkdirSync("dist/hook/drawbridge-dogfood", { recursive: true });
fs.copyFileSync("hook/notify.js", "dist/hook/notify.js");
fs.copyFileSync("hook/pause.js", "dist/hook/pause.js");
fs.copyFileSync("hook/drawbridge-dogfood/SKILL.md", "dist/hook/drawbridge-dogfood/SKILL.md");
