import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isDirectExecution, runCli } from "./index.ts";

function captureIo(cwd: string, fetchImpl?: typeof globalThis.fetch) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      cwd,
      env: {},
      stdout: (msg: string) => out.push(msg),
      stderr: (msg: string) => err.push(msg),
      fetch: fetchImpl ?? globalThis.fetch,
    },
  };
}

describe("@limitry/cli", () => {
  it("scaffolds starter config via init and passes local policy test suite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "limitry-cli-"));
    try {
      const cap1 = captureIo(dir);
      expect(await runCli(["init", "--project", "acme-api"], cap1.io)).toBe(0);
      expect(cap1.out.join("\n")).toContain("Created");

      // Refuses to overwrite without --force
      const capOverwrite = captureIo(dir);
      expect(await runCli(["init"], capOverwrite.io)).toBe(1);
      expect(capOverwrite.err.join("\n")).toContain("--force");

      // Batch policy test runner passes all starter cases
      const capTest = captureIo(dir);
      expect(await runCli(["test"], capTest.io)).toBe(0);
      expect(capTest.out.join("\n")).toContain("4/4 policy tests passed.");

      // Ad-hoc dry-run evaluation
      const capAdhoc = captureIo(dir);
      expect(
        await runCli(
          [
            "test",
            "--action",
            "provision_addon",
            "--params",
            '{"addonId":"gpu","monthlyCostCents":12000}',
            "--env",
            "production",
          ],
          capAdhoc.io,
        ),
      ).toBe(0);
      const parsed = JSON.parse(capAdhoc.out.join("\n")) as {
        decision: string;
        reasonCode: string;
      };
      expect(parsed.decision).toBe("require_approval");
      expect(parsed.reasonCode).toBe("spend_threshold_exceeded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports action manifest, scans TS/Python source files, computes params_hash, and syncs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "limitry-cli-scan-"));
    try {
      const capInit = captureIo(dir);
      expect(await runCli(["init", "--project", "acme-scan"], capInit.io)).toBe(0);

      writeFileSync(
        join(dir, "routes.ts"),
        `const a = defineAction({ action: "upgrade_plan", riskTags: ["financial"] });\n`,
      );
      writeFileSync(
        join(dir, "tools.py"),
        `act = define_action("revoke_credentials", risk_tags=["security"])\n`,
      );

      const capManifest = captureIo(dir);
      expect(await runCli(["manifest", "--scan", "."], capManifest.io)).toBe(0);
      const manifest = JSON.parse(capManifest.out.join("\n")) as {
        actions: Array<{ action: string }>;
        discoveredInSource: Array<{ action: string }>;
      };
      expect(manifest.actions.map((a) => a.action)).toContain("provision_addon");
      expect(manifest.discoveredInSource.map((a) => a.action)).toEqual([
        "revoke_credentials",
        "upgrade_plan",
      ]);

      // Hash helper
      const capHash = captureIo(dir);
      expect(
        await runCli(
          ["hash", "--action", "delete_database", "--params", '{"id":"db_1"}'],
          capHash.io,
        ),
      ).toBe(0);
      const hashOut = JSON.parse(capHash.out.join("\n")) as { paramsHash: string };
      expect(hashOut.paramsHash.startsWith("sha256:")).toBe(true);

      // Dry-run sync
      const capDry = captureIo(dir);
      expect(await runCli(["sync", "--dry-run"], capDry.io)).toBe(0);
      expect(JSON.parse(capDry.out.join("\n"))).toMatchObject({
        dryRun: true,
        actionsCount: 3,
        rulesCount: 3,
      });

      // Live sync against mocked control plane (/v1/actions & /v1/policy via management key)
      const syncCalls: string[] = [];
      const capSync = captureIo(dir, async (input, init) => {
        syncCalls.push(`${init?.method ?? "GET"} ${String(input)}`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      expect(
        await runCli(
          ["sync", "--api-url", "https://api.limitry.test", "--api-key", "lmt_mgmt_test"],
          capSync.io,
        ),
      ).toBe(0);
      expect(syncCalls).toEqual([
        "POST https://api.limitry.test/v1/actions",
        "POST https://api.limitry.test/v1/actions",
        "POST https://api.limitry.test/v1/actions",
        "PUT https://api.limitry.test/v1/policy",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects direct execution through npm/npx bin symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "limitry-cli-bin-"));
    try {
      const targetUrl = new URL("./index.ts", import.meta.url).href;
      const linkPath = join(dir, "limitry");
      symlinkSync(fileURLToPath(targetUrl), linkPath);
      expect(isDirectExecution(linkPath, targetUrl)).toBe(true);
      expect(isDirectExecution(join(dir, "other.js"), targetUrl)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
