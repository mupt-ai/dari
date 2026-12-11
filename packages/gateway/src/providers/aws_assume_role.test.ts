import { expect, test } from "bun:test";

import {
  awsRoleCredentials,
  createAwsRoleCredentials,
  type AssumedRoleCredentials,
} from "./aws_assume_role.js";
import type { AwsAssumeRoleProviderAuth } from "../types.js";

const roleAuth: AwsAssumeRoleProviderAuth = {
  type: "aws_assume_role",
  role_arn: "arn:aws:iam::123456789012:role/dari-bedrock",
  external_id: "org_123",
  region: "us-east-1",
};

const noMachine = () => Promise.reject(new Error("must not read the machine"));

function issued(suffix: string, expiresAt: number): AssumedRoleCredentials {
  return {
    type: "aws_sigv4",
    access_key_id: `ASIA${suffix}`,
    secret_access_key: `secret-${suffix}`,
    session_token: `session-${suffix}`,
    region: "us-east-1",
    expires_at: expiresAt,
  };
}

test("passes bearer and SigV4 authentication through untouched", async () => {
  const credentials = createAwsRoleCredentials({
    assumeRole: () => Promise.reject(new Error("must not assume")),
    machineCredentials: () => Promise.reject(new Error("must not read the machine")),
  });
  const bearer = { type: "bearer" as const, apiKey: "key" };
  const sigv4 = {
    type: "aws_sigv4" as const,
    access_key_id: "AKIA",
    secret_access_key: "secret",
    region: "us-east-1",
  };
  expect(await credentials.resolve(bearer)).toBe(bearer);
  expect(await credentials.resolve(sigv4)).toBe(sigv4);
});

test("assumes the role once and reuses credentials until near expiry", async () => {
  let clock = 1_000_000;
  let calls = 0;
  const credentials = createAwsRoleCredentials({
    now: () => clock,
    assumeRole: async () => {
      calls += 1;
      return issued(String(calls), clock + 60 * 60_000);
    },
    machineCredentials: noMachine,
  });

  expect(await credentials.resolve(roleAuth)).toEqual({
    type: "aws_sigv4",
    access_key_id: "ASIA1",
    secret_access_key: "secret-1",
    session_token: "session-1",
    region: "us-east-1",
  });
  expect(credentials.secrets(roleAuth)).toEqual([
    "ASIA1",
    "secret-1",
    "session-1",
  ]);

  clock += 50 * 60_000;
  await credentials.resolve(roleAuth);
  expect(calls).toBe(1);

  // Inside the five-minute refresh margin: re-assume.
  clock += 6 * 60_000;
  const refreshed = await credentials.resolve(roleAuth);
  expect(calls).toBe(2);
  expect(refreshed.type === "aws_sigv4" && refreshed.access_key_id).toBe("ASIA2");

  // A stream that started before the refresh still signs with ASIA1, so both
  // sets stay scrubbable until the old one expires.
  expect(credentials.secrets(roleAuth)).toEqual([
    "ASIA2",
    "secret-2",
    "session-2",
    "ASIA1",
    "secret-1",
    "session-1",
  ]);
  clock += 5 * 60_000;
  expect(credentials.secrets(roleAuth)).toEqual(["ASIA2", "secret-2", "session-2"]);
});

test("caches per role, external ID, and region", async () => {
  const seen: string[] = [];
  const credentials = createAwsRoleCredentials({
    assumeRole: async (auth) => {
      seen.push(`${auth.role_arn}|${auth.external_id}|${auth.region}`);
      return issued(String(seen.length), Date.now() + 60 * 60_000);
    },
    machineCredentials: noMachine,
  });
  await credentials.resolve(roleAuth);
  await credentials.resolve({ ...roleAuth, external_id: "org_other" });
  await credentials.resolve({ ...roleAuth, region: "eu-west-1" });
  await credentials.resolve(roleAuth);
  expect(seen).toEqual([
    "arn:aws:iam::123456789012:role/dari-bedrock|org_123|us-east-1",
    "arn:aws:iam::123456789012:role/dari-bedrock|org_other|us-east-1",
    "arn:aws:iam::123456789012:role/dari-bedrock|org_123|eu-west-1",
  ]);
});

test("shares one in-flight AssumeRole call and retries after failure", async () => {
  let calls = 0;
  let fail = true;
  const credentials = createAwsRoleCredentials({
    assumeRole: async () => {
      calls += 1;
      await Promise.resolve();
      if (fail) throw new Error("AccessDenied");
      return issued(String(calls), Date.now() + 60 * 60_000);
    },
    machineCredentials: noMachine,
  });

  const attempts = await Promise.allSettled([
    credentials.resolve(roleAuth),
    credentials.resolve(roleAuth),
  ]);
  expect(attempts.map((attempt) => attempt.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(calls).toBe(1);
  expect(credentials.secrets(roleAuth)).toEqual([]);

  fail = false;
  const resolved = await credentials.resolve(roleAuth);
  expect(calls).toBe(2);
  expect(resolved.type).toBe("aws_sigv4");
});

test("signs ambient auth with the machine's credentials and scrubs the last two sets", async () => {
  let calls = 0;
  const credentials = createAwsRoleCredentials({
    assumeRole: () => Promise.reject(new Error("must not assume")),
    machineCredentials: async () => {
      calls += 1;
      return calls < 3
        ? { accessKeyId: "ASIAPOD1", secretAccessKey: "pod-secret-1", sessionToken: "pod-session-1" }
        : { accessKeyId: `ASIAPOD${calls - 1}`, secretAccessKey: `pod-secret-${calls - 1}` };
    },
  });
  const ambient = { type: "aws_ambient" as const, region: "us-west-2" };

  expect(await credentials.resolve(ambient)).toEqual({
    type: "aws_sigv4",
    access_key_id: "ASIAPOD1",
    secret_access_key: "pod-secret-1",
    session_token: "pod-session-1",
    region: "us-west-2",
  });
  await credentials.resolve(ambient);
  expect(credentials.secrets(ambient)).toEqual(["ASIAPOD1", "pod-secret-1", "pod-session-1"]);

  // The chain refreshed: both sets stay scrubbable, then the oldest drops.
  expect((await credentials.resolve(ambient)).type).toBe("aws_sigv4");
  expect(credentials.secrets(ambient)).toEqual([
    "ASIAPOD2",
    "pod-secret-2",
    "ASIAPOD1",
    "pod-secret-1",
    "pod-session-1",
  ]);
  await credentials.resolve(ambient);
  expect(credentials.secrets(ambient)).toEqual(["ASIAPOD3", "pod-secret-3", "ASIAPOD2", "pod-secret-2"]);
});

async function withEnv(vars: Record<string, string | undefined>, run: () => Promise<void>) {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(vars);
  try {
    await run();
  } finally {
    apply(saved);
  }
}

test("ambient auth and role assumption without keys refuse until the operator opts in", async () => {
  await withEnv({
    DARI_GATEWAY_AWS_AMBIENT_AUTH: undefined,
    DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID: undefined,
    DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY: undefined,
  }, async () => {
    await expect(awsRoleCredentials.resolve({ type: "aws_ambient", region: "us-east-1" }))
      .rejects.toThrow("Set DARI_GATEWAY_AWS_AMBIENT_AUTH=true");
    await expect(awsRoleCredentials.resolve(roleAuth))
      .rejects.toThrow("DARI_GATEWAY_AWS_AMBIENT_AUTH is not \"true\"");
  });
});

test("one AssumeRole key without the other refuses instead of using the machine", async () => {
  await withEnv({
    DARI_GATEWAY_AWS_AMBIENT_AUTH: "true",
    DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID: "AKIAONLY",
    DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY: undefined,
  }, async () => {
    await expect(awsRoleCredentials.resolve(roleAuth))
      .rejects.toMatchObject({ code: "configuration_error" });
  });
});

test("role assumption on a machine without AWS credentials stays a configuration error", async () => {
  await withEnv({
    DARI_GATEWAY_AWS_AMBIENT_AUTH: "true",
    DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID: undefined,
    DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY: undefined,
    AWS_ACCESS_KEY_ID: undefined,
    AWS_SECRET_ACCESS_KEY: undefined,
    AWS_SESSION_TOKEN: undefined,
    AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
    AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
    AWS_PROFILE: "dari-test-missing-profile",
    AWS_CONFIG_FILE: "/nonexistent/dari-aws-config",
    AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/dari-aws-credentials",
    AWS_EC2_METADATA_DISABLED: "true",
  }, async () => {
    await expect(awsRoleCredentials.resolve(roleAuth))
      .rejects.toMatchObject({ code: "configuration_error" });
  });
});

test("the pinned STS client loads and builds an AssumeRole command under Bun", async () => {
  // The bundled Bedrock client pins @smithy/core; a mismatched client-sts
  // release throws at module load, which the fake assumeRole above never hits.
  const { AssumeRoleCommand, STSClient } = await import("@aws-sdk/client-sts");
  const client = new STSClient({
    region: "us-east-1",
    credentials: { accessKeyId: "AKIATEST", secretAccessKey: "secret" },
  });
  const command = new AssumeRoleCommand({
    RoleArn: roleAuth.role_arn,
    ExternalId: roleAuth.external_id,
    RoleSessionName: "dari-routing",
  });
  expect(command.input.ExternalId).toBe("org_123");
  client.destroy();
});
