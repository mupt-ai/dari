import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { defaultProvider } from "@aws-sdk/credential-provider-node";

import { HttpError } from "../http/errors.js";
import type {
  AwsAmbientProviderAuth,
  AwsAssumeRoleProviderAuth,
  AwsSigV4ProviderAuth,
  ProviderAuth,
  ResolvedProviderAuth,
} from "../types.js";

const ROLE_SESSION_NAME = "dari-routing";
// AssumeRole always goes through this regional STS endpoint. The customer's
// Bedrock region may be an opt-in region Dari's own account has not enabled,
// where a regional STS call would fail. Regional endpoints issue v2 tokens
// that are valid in every region, so the temporary credentials still sign
// Bedrock requests in the customer's region.
const STS_REGION = "us-east-1";
// Re-assume the role this long before the temporary credentials expire so a
// long Bedrock stream never starts on credentials that lapse mid-request.
const REFRESH_MARGIN_MS = 5 * 60_000;
// The operator's opt-in to signing with this machine's own AWS identity: an
// `aws_ambient` router, and assuming roles without the access keys below.
// Off unless set to "true"; hosted Dari never sets it, so no router there can
// borrow the runtime's AWS identity.
export const AMBIENT_AWS_ENV = "DARI_GATEWAY_AWS_AMBIENT_AUTH";

export type AssumedRoleCredentials = AwsSigV4ProviderAuth & {
  session_token: string;
  expires_at: number;
};

export type AssumeRoleFn = (
  auth: AwsAssumeRoleProviderAuth,
) => Promise<AssumedRoleCredentials>;

export type AwsCredentialIdentity = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

/** This machine's AWS credentials; throws when the operator has not opted in. */
export type MachineCredentialsFn = () => Promise<AwsCredentialIdentity>;

export type AwsRoleCredentials = {
  /**
   * Swap an AssumeRole or ambient auth for SigV4 credentials; other auth
   * passes through.
   */
  resolve(auth: ProviderAuth): Promise<ResolvedProviderAuth>;
  /** Credential values already issued for this auth, for log scrubbing. */
  secrets(auth: AwsAssumeRoleProviderAuth | AwsAmbientProviderAuth): string[];
};

export function createAwsRoleCredentials(deps: {
  assumeRole: AssumeRoleFn;
  machineCredentials: MachineCredentialsFn;
  now?: () => number;
}): AwsRoleCredentials {
  const now = deps.now ?? Date.now;
  const issued = new Map<string, AssumedRoleCredentials>();
  // Credentials replaced by a refresh stay scrubbable until they expire:
  // a stream that started before the refresh still signs with them.
  const retired = new Map<string, AssumedRoleCredentials[]>();
  const inflight = new Map<string, Promise<AssumedRoleCredentials>>();
  // The machine's last two credential sets: a stream that started before the
  // provider chain refreshed still signs with the older one.
  let machine: AwsCredentialIdentity[] = [];

  function assume(auth: AwsAssumeRoleProviderAuth): Promise<AssumedRoleCredentials> {
    const key = cacheKey(auth);
    const cached = issued.get(key);
    if (cached && cached.expires_at - now() > REFRESH_MARGIN_MS) {
      return Promise.resolve(cached);
    }
    let pending = inflight.get(key);
    if (!pending) {
      pending = deps.assumeRole(auth)
        .then((credentials) => {
          const previous = issued.get(key);
          if (previous) {
            retired.set(key, [
              ...(retired.get(key) ?? []).filter((c) => c.expires_at > now()),
              previous,
            ]);
          }
          issued.set(key, credentials);
          return credentials;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    return pending;
  }

  return {
    async resolve(auth) {
      if (auth.type === "aws_ambient") {
        const credentials = await deps.machineCredentials();
        if (machine[0]?.accessKeyId !== credentials.accessKeyId) {
          machine = [credentials, ...machine].slice(0, 2);
        }
        return {
          type: "aws_sigv4",
          access_key_id: credentials.accessKeyId,
          secret_access_key: credentials.secretAccessKey,
          session_token: credentials.sessionToken ?? null,
          region: auth.region,
        };
      }
      if (auth.type !== "aws_assume_role") return auth;
      const { expires_at: _expiresAt, ...credentials } = await assume(auth);
      return credentials;
    },
    secrets(auth) {
      if (auth.type === "aws_ambient") {
        return machine.flatMap((c) => [
          c.accessKeyId,
          c.secretAccessKey,
          ...(c.sessionToken ? [c.sessionToken] : []),
        ]);
      }
      const key = cacheKey(auth);
      const current = issued.get(key);
      const live = [
        ...(current ? [current] : []),
        ...(retired.get(key) ?? []).filter((c) => c.expires_at > now()),
      ];
      return live.flatMap((c) => [c.access_key_id, c.secret_access_key, c.session_token]);
    },
  };
}

function cacheKey(auth: AwsAssumeRoleProviderAuth): string {
  return `${auth.role_arn}\n${auth.external_id}\n${auth.region}`;
}

export async function stsAssumeRole(
  auth: AwsAssumeRoleProviderAuth,
): Promise<AssumedRoleCredentials> {
  const accessKeyId = process.env.DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY?.trim();
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new HttpError(
      500,
      "Set both DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID and DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY, or neither.",
      "configuration_error",
    );
  }
  if (!accessKeyId && !ambientAwsEnabled()) {
    throw new HttpError(
      500,
      `DARI_AWS_ASSUME_ROLE_ACCESS_KEY_ID and DARI_AWS_ASSUME_ROLE_SECRET_ACCESS_KEY are not configured, and ${AMBIENT_AWS_ENV} is not "true".`,
      "configuration_error",
    );
  }
  const client = new STSClient({
    region: STS_REGION,
    credentials: accessKeyId && secretAccessKey
      ? { accessKeyId, secretAccessKey }
      : machineCredentials,
  });
  let result;
  try {
    result = await client.send(
      new AssumeRoleCommand({
        RoleArn: auth.role_arn,
        ExternalId: auth.external_id,
        RoleSessionName: ROLE_SESSION_NAME,
      }),
    );
  } catch (error) {
    // The machine's own credentials failed: a configuration error, kept as one.
    if (error instanceof HttpError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`AWS AssumeRole for ${auth.role_arn} failed: ${reason}`, { cause: error });
  } finally {
    client.destroy();
  }
  const credentials = result.Credentials;
  if (
    !credentials?.AccessKeyId
    || !credentials.SecretAccessKey
    || !credentials.SessionToken
    || !credentials.Expiration
  ) {
    throw new Error(`AWS AssumeRole for ${auth.role_arn} returned incomplete credentials.`);
  }
  return {
    type: "aws_sigv4",
    access_key_id: credentials.AccessKeyId,
    secret_access_key: credentials.SecretAccessKey,
    session_token: credentials.SessionToken,
    region: auth.region,
    expires_at: credentials.Expiration.getTime(),
  };
}

function ambientAwsEnabled(): boolean {
  return process.env[AMBIENT_AWS_ENV]?.trim() === "true";
}

let machineChain: ReturnType<typeof defaultProvider> | undefined;

async function machineCredentials(): Promise<AwsCredentialIdentity> {
  if (!ambientAwsEnabled()) {
    throw new HttpError(
      500,
      `Set ${AMBIENT_AWS_ENV}=true to sign Amazon Bedrock with this machine's own AWS credentials.`,
      "configuration_error",
    );
  }
  // The default chain caches its credentials and refreshes them before they expire.
  machineChain ??= defaultProvider();
  try {
    return await machineChain();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HttpError(
      500,
      `${AMBIENT_AWS_ENV} is set, but this machine has no AWS credentials: ${reason}`,
      "configuration_error",
    );
  }
}

export const awsRoleCredentials = createAwsRoleCredentials({
  assumeRole: stsAssumeRole,
  machineCredentials,
});
