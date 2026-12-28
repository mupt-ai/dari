/* The plan and key secrets a request may carry for its own grant, which a
   platform reads from it (GatewayPlatform.requestCredentials). */

import type { SubscriptionKind } from "../types.js";

export type LinkPlanSecret = {
  kind: SubscriptionKind;
  access_token: string;
  refresh_token: string;
  expires_at: string;
  account_id?: string;
};

export type LinkKeySecret = {
  kind: "api_key";
  provider: string;
  key: string;
};

export type LinkCredentialEntry = LinkPlanSecret | LinkKeySecret;

export type LinkCredentialMap = Record<string, LinkCredentialEntry>;

/**
 * Credential entry passed into router resolution (from `Dari-Credentials` or a
 * child token): never carries `refresh_token`, since resolve only serves calls.
 */
export type LinkRequestCredential = Omit<LinkPlanSecret, "refresh_token"> | LinkKeySecret;

export type LinkRequestCredentialMap = Record<string, LinkRequestCredential>;
