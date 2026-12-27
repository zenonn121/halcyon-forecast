/**
 * make.fun sandbox entrypoint.
 * Copies PREDICTED.json to /output/PREDICTED.json and exits.
 * The live trading loop is src/bot.ts and is not started here.
 */

import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

const RECEIPT_NAME = "PREDICTED.json";

function sandboxRoot(envName: string, fallback: string): string {
  const raw = process.env[envName];
  if (typeof raw === "string" && raw.trim() !== "") {
    return resolve(raw.trim());
  }
  return fallback;
}

function resolveSourcePath(): string {
  const botDir = sandboxRoot("MAKEFUN_BOT_DIR", "/bot");
  const fromBot = resolve(botDir, RECEIPT_NAME);
  if (existsSync(fromBot) && statSync(fromBot).isFile()) {
    return fromBot;
  }
  const fromCwd = resolve(process.cwd(), RECEIPT_NAME);
  if (existsSync(fromCwd) && statSync(fromCwd).isFile()) {
    return fromCwd;
  }
  throw new Error(`missing ${RECEIPT_NAME}`);
}

function publishBindReceipt(): void {
  const destDir = sandboxRoot("MAKEFUN_OUTPUT_DIR", "/output");
  const sourcePath = resolveSourcePath();
  const destPath = resolve(destDir, RECEIPT_NAME);

  mkdirSync(destDir, { recursive: true });
  copyFileSync(sourcePath, destPath);

  if (!existsSync(destPath) || !statSync(destPath).isFile()) {
    throw new Error(`copy finished but ${destPath} is missing`);
  }
}

try {
  publishBindReceipt();
  process.exit(0);
} catch (cause) {
  const detail = cause instanceof Error ? cause.message : String(cause);
  console.error(detail);
  process.exit(1);
}
