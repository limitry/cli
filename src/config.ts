import { readFileSync } from "node:fs";
import type { CallerType, DecisionOutcome, FailMode, PolicyRule, RiskTag } from "@limitry/sdk/core";

export const DEFAULT_API_URL = "https://api.limitry.com";
export const STAGE_API_URL = "https://api.stage.limitry.com";

export function resolveDefaultApiUrl(env: Record<string, string | undefined>): string {
  const explicit = env.LIMITRY_API_URL?.trim() || env.API_URL?.trim();
  if (explicit) {
    return explicit;
  }
  const appEnv = (env.APP_ENV ?? "").trim().toLowerCase();
  if (appEnv === "stage" || appEnv === "staging") {
    return STAGE_API_URL;
  }
  if (appEnv === "local" || appEnv === "dev" || appEnv === "development") {
    const port = env.API_PORT?.trim() || "8787";
    return `http://localhost:${port}`;
  }
  return DEFAULT_API_URL;
}

export interface CliActionManifestItem {
  action: string;
  description?: string;
  riskTags: RiskTag[];
  failMode: FailMode;
  redactPaths?: string[];
}

export interface CliPolicyTestCase {
  name: string;
  action: string;
  riskTags?: RiskTag[];
  tenantId?: string;
  environment?: string;
  caller?: {
    id: string;
    type: CallerType;
    scopes?: string[];
  };
  params?: Record<string, unknown>;
  expectDecision: DecisionOutcome;
  expectReasonCode?: string;
}

export interface LimitryConfig {
  schemaVersion: 1;
  projectSlug: string;
  projectId?: string;
  apiUrl?: string;
  actions: CliActionManifestItem[];
  policy: {
    defaultEffect: DecisionOutcome;
    rules: PolicyRule[];
  };
  tests?: CliPolicyTestCase[];
}

export function createStarterConfig(projectSlug = "my-app"): LimitryConfig {
  return {
    schemaVersion: 1,
    projectSlug,
    apiUrl: DEFAULT_API_URL,
    actions: [
      {
        action: "provision_addon",
        description: "Provision a paid workspace add-on or tier upgrade",
        riskTags: ["financial", "production"],
        failMode: "closed",
        redactPaths: ["paymentMethodRef"],
      },
      {
        action: "delete_database",
        description: "Permanently delete a database cluster",
        riskTags: ["destructive", "production"],
        failMode: "closed",
      },
      {
        action: "send_broadcast_email",
        description: "Send a bulk email broadcast to workspace recipients",
        riskTags: ["external_comms", "velocity"],
        failMode: "closed",
        redactPaths: ["htmlBody"],
      },
    ],
    policy: {
      defaultEffect: "allow",
      rules: [
        {
          id: "r_locked_delete_prod",
          description: "Always require approval for production database deletions",
          locked: true,
          priority: 100,
          match: { actions: ["delete_database"], environments: ["production"] },
          effect: "require_approval",
          reasonCode: "destructive_action",
          approvalTtlSeconds: 300,
        },
        {
          id: "r_addon_spend_threshold",
          description: "Require approval for add-ons >= $50/month triggered by agents",
          priority: 80,
          match: {
            actions: ["provision_addon"],
            environments: ["production"],
            callerTypes: ["agent", "api_key"],
          },
          when: { field: "params.monthlyCostCents", op: "gte", value: 5000 },
          effect: "require_approval",
          reasonCode: "spend_threshold_exceeded",
          approvalTtlSeconds: 300,
        },
        {
          id: "r_broadcast_velocity_cap",
          description: "Circuit breaker capping broadcasts to 5 per hour per tenant",
          locked: true,
          priority: 60,
          match: { actions: ["send_broadcast_email"] },
          effect: "allow",
          counter: {
            id: "hourly_broadcasts",
            max: 5,
            windowSeconds: 3600,
            scope: "tenant",
            onExceed: "deny",
          },
          reasonCode: "broadcast_velocity_cap",
        },
      ],
    },
    tests: [
      {
        name: "requires approval for production delete_database",
        action: "delete_database",
        environment: "production",
        params: { databaseId: "db_prod_1" },
        expectDecision: "require_approval",
        expectReasonCode: "destructive_action",
      },
      {
        name: "allows delete_database in staging",
        action: "delete_database",
        environment: "staging",
        params: { databaseId: "db_stg_1" },
        expectDecision: "allow",
      },
      {
        name: "requires approval for paid add-on >= $50/mo",
        action: "provision_addon",
        environment: "production",
        caller: { id: "agent_1", type: "agent" },
        params: { addonId: "dedicated-ip", monthlyCostCents: 9900 },
        expectDecision: "require_approval",
        expectReasonCode: "spend_threshold_exceeded",
      },
      {
        name: "allows low-cost add-on below threshold",
        action: "provision_addon",
        environment: "production",
        caller: { id: "agent_1", type: "agent" },
        params: { addonId: "extra-seat", monthlyCostCents: 1500 },
        expectDecision: "allow",
      },
    ],
  };
}

export function loadConfig(configPath: string): LimitryConfig {
  const raw = readFileSync(configPath, "utf-8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config file ${configPath}: expected JSON object.`);
  }
  const cfg = parsed as Partial<LimitryConfig>;
  if (cfg.schemaVersion !== 1 || !cfg.projectSlug || !Array.isArray(cfg.actions) || !cfg.policy) {
    throw new Error(
      `Invalid config file ${configPath}: required fields schemaVersion=1, projectSlug, actions, policy.`,
    );
  }
  return cfg as LimitryConfig;
}
