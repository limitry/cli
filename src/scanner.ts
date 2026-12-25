import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export interface ScannedAction {
  action: string;
  file: string;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "dist",
  ".turbo",
  ".astro",
  "__pycache__",
]);
const SCAN_EXTS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".py"]);

const TS_DEFINE_ACTION_RE = /defineAction\s*\(\s*\{[^}]*?\baction\s*:\s*["'`]([^"'`]+)["'`]/gs;
const PY_DEFINE_ACTION_RE = /define_action\s*\(\s*(?:action\s*=\s*)?["']([^"']+)["']/g;

/**
 * Recursively scan TypeScript/JavaScript and Python source files for `defineAction` / `define_action` calls.
 */
export function scanDirectoryForActions(rootDir: string): ScannedAction[] {
  const results: ScannedAction[] = [];
  const seen = new Set<string>();

  function walk(currentDir: string): void {
    const entries = readdirSync(currentDir);
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const fullPath = join(currentDir, entry);
      const st = statSync(fullPath);
      if (st.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const ext = extname(entry);
      if (!SCAN_EXTS.has(ext)) continue;

      const content = readFileSync(fullPath, "utf-8");
      const regex = ext === ".py" ? PY_DEFINE_ACTION_RE : TS_DEFINE_ACTION_RE;
      regex.lastIndex = 0;
      let match = regex.exec(content);
      while (match !== null) {
        const actionKey = match[1];
        if (actionKey) {
          const dedupeKey = `${actionKey}::${fullPath}`;
          if (!seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            results.push({ action: actionKey, file: fullPath });
          }
        }
        match = regex.exec(content);
      }
    }
  }

  walk(rootDir);
  results.sort((a, b) => a.action.localeCompare(b.action));
  return results;
}
