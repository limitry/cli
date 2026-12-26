#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildParamsHashPreimage,
  type CallerType,
  computeParamsHash,
  evaluatePolicy,
  type PolicyDocument,
  type RiskTag,
} from "@limitry/sdk/core";
import { createStarterConfig, loadConfig, resolveDefaultApiUrl } from "./config.ts";
import { scanDirectoryForActions } from "./scanner.ts";

export interface CliIo {
  stdout: (msg: string) => void;
  stderr: (msg: string) => void;
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof globalThis.fetch;
}

const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version?: string;
};
const VERSION = pkgJson.version ?? "0.1.0";

const HELP_TEXT = `limitry v${VERSION} — Local guardrail policy testing, manifest export, and sync

Usage:
  limitry init [--dir <path>] [--project <slug>] [--force]
  limitry manifest [--config <path>] [--scan <dir>] [--out <path>]
  limitry sync [--config <path>] [--api-url <url>] [--api-key <key>] [--dry-run]
  limitry test [--config <path>] [--action <key>] [--params <json>] [--env <env>] [--tenant <id>] [--caller-type <type>]
  limitry hash --action <key> [--params <json>]
`;

export async function runCli(argv: string[], ioOverrides?: Partial<CliIo>): Promise<number> {
  const io: CliIo = {
    stdout: (msg) => console.log(msg),
    stderr: (msg) => console.error(msg),
    cwd: process.cwd(),
    env: process.env,
    fetch: globalThis.fetch,
    ...ioOverrides,
  };

  const command = argv[0];
  if (!command || command === "--help" || command === "-h") {
    io.stdout(HELP_TEXT.trimEnd());
    return 0;
  }
  if (command === "--version" || command === "-v") {
    io.stdout(VERSION);
    return 0;
  }

  const subArgs = argv.slice(1);

  try {
    if (command === "init") {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          dir: { type: "string" },
          project: { type: "string" },
          force: { type: "boolean", default: false },
        },
      });
      const targetDir = resolve(io.cwd, values.dir ?? ".");
      const outPath = resolve(targetDir, "limitry.config.json");
      if (existsSync(outPath) && !values.force) {
        io.stderr(`Config already exists at ${outPath}. Pass --force to overwrite.`);
        return 1;
      }
      const starter = createStarterConfig(values.project ?? "my-app");
      writeFileSync(outPath, `${JSON.stringify(starter, null, 2)}\n`, "utf-8");
      io.stdout(
        `Created ${outPath} with ${starter.actions.length} starter actions and ${starter.policy.rules.length} rules.`,
      );
      return 0;
    }

    if (command === "manifest") {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          config: { type: "string" },
          scan: { type: "string" },
          out: { type: "string" },
        },
      });
      const configPath = resolve(io.cwd, values.config ?? "limitry.config.json");
      const config = existsSync(configPath) ? loadConfig(configPath) : null;
      const scanned = values.scan ? scanDirectoryForActions(resolve(io.cwd, values.scan)) : [];

      const manifest = {
        schemaVersion: 1,
        projectSlug: config?.projectSlug ?? "unknown",
        actions: config?.actions ?? [],
        discoveredInSource: scanned,
      };
      const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
      if (values.out) {
        const outPath = resolve(io.cwd, values.out);
        writeFileSync(outPath, serialized, "utf-8");
        io.stdout(`Wrote action manifest to ${outPath}`);
      } else {
        io.stdout(serialized.trimEnd());
      }
      return 0;
    }

    if (command === "hash") {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          action: { type: "string" },
          params: { type: "string" },
        },
      });
      if (!values.action) {
        io.stderr("Missing required --action <key>.");
        return 1;
      }
      const params = values.params ? (JSON.parse(values.params) as Record<string, unknown>) : {};
      const preimage = buildParamsHashPreimage(values.action, params);
      const hash = await computeParamsHash(values.action, params);
      io.stdout(JSON.stringify({ action: values.action, preimage, paramsHash: hash }, null, 2));
      return 0;
    }

    if (command === "test") {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          config: { type: "string" },
          action: { type: "string" },
          params: { type: "string" },
          env: { type: "string" },
          tenant: { type: "string" },
          "caller-type": { type: "string" },
        },
      });
      const configPath = resolve(io.cwd, values.config ?? "limitry.config.json");
      const config = loadConfig(configPath);
      const policyDoc: PolicyDocument = {
        schemaVersion: 1,
        projectId: config.projectId ?? config.projectSlug,
        tenantId: null,
        version: 1,
        defaultEffect: config.policy.defaultEffect,
        rules: config.policy.rules,
        issuedAt: new Date().toISOString(),
      };
      const actionMap = new Map(config.actions.map((a) => [a.action, a]));

      // Single ad-hoc dry-run mode
      if (values.action) {
        const params = values.params ? (JSON.parse(values.params) as Record<string, unknown>) : {};
        const riskTags: RiskTag[] = actionMap.get(values.action)?.riskTags ?? [];
        const result = evaluatePolicy(
          {
            action: { key: values.action, riskTags },
            tenantId: values.tenant ?? "ten_local",
            params,
            caller: {
              id: "caller_local",
              type: (values["caller-type"] as CallerType | undefined) ?? "agent",
            },
            context: { environment: values.env ?? "production" },
          },
          policyDoc,
        );
        io.stdout(JSON.stringify(result, null, 2));
        return 0;
      }

      // Batch assertion suite mode
      const cases = config.tests ?? [];
      if (cases.length === 0) {
        io.stderr(
          "No test cases found in config `tests` array. Pass --action for an ad-hoc dry-run.",
        );
        return 1;
      }

      let failed = 0;
      for (const tc of cases) {
        const riskTags: RiskTag[] = tc.riskTags ?? actionMap.get(tc.action)?.riskTags ?? [];
        const result = evaluatePolicy(
          {
            action: { key: tc.action, riskTags },
            tenantId: tc.tenantId ?? "ten_local",
            params: tc.params ?? {},
            caller: tc.caller ?? { id: "agent_local", type: "agent" },
            context: { environment: tc.environment ?? "production" },
          },
          policyDoc,
        );

        const decisionOk = result.decision === tc.expectDecision;
        const reasonOk =
          tc.expectReasonCode === undefined || result.reasonCode === tc.expectReasonCode;

        if (decisionOk && reasonOk) {
          io.stdout(`PASS  ${tc.name} (${result.decision}: ${result.reasonCode})`);
        } else {
          failed += 1;
          io.stderr(
            `FAIL  ${tc.name} — expected ${tc.expectDecision}${tc.expectReasonCode ? ` (${tc.expectReasonCode})` : ""}, got ${result.decision} (${result.reasonCode})`,
          );
        }
      }

      io.stdout(`${cases.length - failed}/${cases.length} policy tests passed.`);
      return failed === 0 ? 0 : 1;
    }

    if (command === "sync") {
      const { values } = parseArgs({
        args: subArgs,
        options: {
          config: { type: "string" },
          "api-url": { type: "string" },
          "api-key": { type: "string" },
          "project-id": { type: "string" },
          "dry-run": { type: "boolean", default: false },
        },
      });
      const configPath = resolve(io.cwd, values.config ?? "limitry.config.json");
      const config = loadConfig(configPath);
      const apiUrl = (
        values["api-url"] ??
        io.env.LIMITRY_API_URL ??
        config.apiUrl ??
        resolveDefaultApiUrl(io.env)
      ).replace(/\/+$/, "");
      const projectId = values["project-id"] ?? io.env.LIMITRY_PROJECT_ID ?? config.projectId;
      const apiKey = values["api-key"] ?? io.env.LIMITRY_API_KEY;

      if (values["dry-run"]) {
        io.stdout(
          JSON.stringify(
            {
              dryRun: true,
              apiUrl,
              projectId: projectId ?? null,
              actionsCount: config.actions.length,
              rulesCount: config.policy.rules.length,
            },
            null,
            2,
          ),
        );
        return 0;
      }

      if (!apiKey) {
        io.stderr("Sync requires a management API key via --api-key or LIMITRY_API_KEY.");
        return 1;
      }

      const headers = {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      };

      for (const act of config.actions) {
        const res = await io.fetch(`${apiUrl}/v1/actions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            actionKey: act.action,
            description: act.description ?? "",
            riskTags: act.riskTags,
            defaultFailMode: act.failMode,
            redactPaths: act.redactPaths ?? [],
          }),
        });
        if (!res.ok) {
          io.stderr(`Failed to sync action '${act.action}' (HTTP ${res.status}).`);
          return 1;
        }
      }

      const polRes = await io.fetch(`${apiUrl}/v1/policy`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          defaultEffect: config.policy.defaultEffect,
          rules: config.policy.rules,
        }),
      });
      if (!polRes.ok) {
        io.stderr(`Failed to sync default policy (HTTP ${polRes.status}).`);
        return 1;
      }

      io.stdout(
        `Synced ${config.actions.length} actions and ${config.policy.rules.length} policy rules to ${apiUrl}.`,
      );
      return 0;
    }

    io.stderr(`Unknown command: ${command}\n\n${HELP_TEXT}`);
    return 1;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export function main(): void {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

export function isDirectExecution(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return resolve(argv1) === resolve(fileURLToPath(moduleUrl));
  }
}

// Run only when invoked directly as CLI entrypoint (including via npm/npx .bin symlinks)
if (isDirectExecution(process.argv[1], import.meta.url)) {
  main();
}
