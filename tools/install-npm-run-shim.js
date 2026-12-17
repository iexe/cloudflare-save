// Cloudflare 的 Deploy to Cloudflare 向导在部分情况下会把 Deploy command
// 预填成 `npx run deploy`。npm 本身没有 `run` 这个可执行文件，会报
// "could not determine executable to run"。
// 这里在 npm install 阶段补一个本地 `run` 命令，把 `npx run <script>`
// 转发回标准的 `npm run <script>`，保证一键部署无需手改命令也能跑通。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const binDir = join(process.cwd(), "node_modules", ".bin");
mkdirSync(binDir, { recursive: true });

const shPath = join(binDir, "run");
const cmdPath = join(binDir, "run.cmd");

writeFileSync(shPath, '#!/bin/sh\nexec npm run "$@"\n', { mode: 0o755 });
writeFileSync(cmdPath, "@echo off\r\ncall npm run %*\r\n");

if (process.platform !== "win32") {
  chmodSync(shPath, 0o755);
}

console.log("[saves] npm run shim installed for Cloudflare Deploy Button");
