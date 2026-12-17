/* Dari Link's rules, once, for every platform. A platform supplies its
   storage (`LinkStore`: the self-hosted gateway's SQLite database, hosted
   Dari's control plane) and its users (`LinkUsers`: who a key or a page
   visitor is, and where their plans and API keys live); `linkPlatform` makes
   the rest: approving grants, managing them, budgets and spend limits,
   personal endpoints, and the token protocol (grants.ts).

   A personal endpoint is a grant the user makes for themselves, on the plans
   and keys they choose, called with a key that does not expire from any app
   that takes the user's own key. Its grants belong to one built-in app,
   `LINK_PERSONAL_CLIENT_ID`, which nothing can sign in to. */

import { randomUUID } from "node:crypto";

import { HttpError } from "../http/errors.js";
import type {
  ChatGPTSignIn,
  LinkBudget,
  LinkBudgetStanding,
  LinkConnect,
  LinkDevice,
  LinkDevicePairing,
  LinkEvent,
  LinkGrant,
  LinkGrantDetail,
  LinkInference,
  LinkKeep,
  LinkKeeps,
  LinkKeyProvider,
  LinkLimit,
  LinkManagedGrant,
  LinkPlanAdded,
  LinkPlatform,
  LinkRouter,
  LinkSignIn,
  LinkSpend,
  LinkSubscription,
} from "./contracts.js";
import type { SubscriptionKind } from "../types.js";
import type { LinkCredentialMap } from "./credentials.js";
import {
  type BudgetUse,
  budgetStandings,
  grantSpend,
  overBudgetUntil,
  usesSince,
} from "./budget.js";
import {
  budgetExhausted,
  limitsReached,
  linkGrantRevoked,
  linkTokenExpired,
  linkUnavailableError,
  userLimitsReached,
} from "./errors.js";
import {
  type ActiveLinkGrant,
  appServes,
  localChatGPT,
  nativeChatGPTClient,
  shareableDevicePlan,
  DEFAULT_KEEP,
  LINK_CLIENT_SECRET_PREFIX,
  LINK_CODE_PREFIX,
  LINK_CODE_TTL_MS,
  type LinkAppRecord,
  type LinkRepo,
  type LinkTokenIssue,
  linkGrants,
  linkHash,
  linkSecret,
  LINK_TOKEN_RETENTION_MS,
  registeredRedirect,
  TOKEN_PREFIX,
} from "./grants.js";

/** The built-in app every personal endpoint's grant belongs to. */
export const LINK_PERSONAL_CLIENT_ID = "lnk_personal";

type MaybePromise<T> = T | Promise<T>;

/** A live grant as stored. */
export type LinkGrantRecord = {
  subscriptionBlocked?: boolean;
  id: string;
  clientId: string;
  // The app's name, or a personal endpoint's own.
  appName: string;
  // The user who approved it; null for a grant from before users had one.
  subject: string | null;
  credentialIds: string[];
  createdAt: string;
  budget: LinkBudget[];
  limits: LinkLimit[];
};

/** Storage for Dari Link: the token protocol's steps, and grants. */
export type LinkStore = LinkRepo & {
  /** Live grants of one user, or of everyone (null), oldest first. */
  grants(subject: string | null): MaybePromise<LinkGrantRecord[]>;
  /** A live grant; null when none is live by that id. */
  grant(grantId: string): MaybePromise<LinkGrantRecord | null>;
  /**
   * Store a grant awaiting its code exchange, and return its id. With
   * `grantId`, give that live grant of this user and app new plans, budget,
   * and code instead; null when there is none.
   */
  saveGrant(request: {
    grantId?: string;
    subject: string;
    clientId: string;
    redirectUri: string;
    codeHash: string;
    codeChallenge: string;
    codeExpiresAt: number;
    keepOrder?: LinkKeeps;
    credentialIds: string[];
    budget: LinkBudget[];
    limits: LinkLimit[];
    now: number;
  }): MaybePromise<string | null>;
  /**
   * Store a personal endpoint: a grant of `LINK_PERSONAL_CLIENT_ID` named
   * `name`, live at once, with its key token, in one step. Its id.
   */
  createEndpoint(request: {
    subject: string;
    name: string;
    credentialIds: string[];
    limits: LinkLimit[];
    key: LinkTokenIssue;
    now: number;
  }): MaybePromise<string>;
  /**
   * Change a live grant's plans, budget, or limits, or an endpoint's name;
   * false when none is live by that id.
   */
  updateGrant(
    grantId: string,
    change: { credentialIds?: string[]; budget?: LinkBudget[]; limits?: LinkLimit[]; name?: string },
  ): MaybePromise<boolean>;
  /** What each of a grant's requests received after `since` used and cost. */
  budgetUses(grantId: string, since: number): MaybePromise<BudgetUse[]>;
};

/** A platform's users: who a key is, and where their plans and keys live. */
export type LinkUsers = {
  /** Restrict new connections to a computer, without changing existing grants. */
  deviceOnboarding?: { chatgpt: boolean };
  /** Signs the pages' cookies; throws HttpError(503, `link_not_configured`) without one. */
  sessionSecret(): string;
  /** See `LinkApprovalPage.signIn`. */
  signIn?: LinkSignIn;
  keyProviders: readonly LinkKeyProvider[];
  /** See `LinkPlatform.httpRedirectHosts`. */
  httpRedirectHosts?: readonly string[];
  /**
   * Whether an app may register with no API key (RFC 7591). Hosted Dari says no,
   * so every app belongs to an organization; a self-hosted gateway's operator
   * decides.
   */
  openRegistration: boolean;
  /**
   * Store a registered app; with `apiKey`, owned by whoever that key is.
   * Throws HttpError(401 or 403) for a key that may not register apps.
   */
  registerApp(app: LinkAppRecord, apiKey: string | undefined): Promise<void>;
  /**
   * Whose grants a management key manages: one user, or everyone (null).
   * Throws HttpError(401 or 403) for a key that manages none.
   */
  manager(apiKey: string): Promise<string | null>;
  /** When a grant's usage is complete through; null when the platform cannot tell. */
  completeThrough(grantId: string): string | null;
  /** A user's plans and API keys, oldest first. */
  plans(subject: string): Promise<LinkSubscription[]>;
  /** The plans and API keys with these ids, whoever added them. */
  plansWithIds(ids: readonly string[]): Promise<LinkSubscription[]>;
  /** The user's routers a grant is served on besides the default; absent on a platform with none. */
  routers?(grantId: string): Promise<LinkRouter[]>;
  /** See `LinkApprovalPage.addKey`; the provider is one of `keyProviders`. */
  addKey(
    subject: string | null,
    provider: string,
    apiKey: string,
    options: { keep: LinkKeep; clientId: string | null },
  ): Promise<LinkPlanAdded>;
  /**
   * See `LinkApprovalPage.startConnect`, with the chosen `keep` mode, the app
   * it is for, and how a ChatGPT plan signs in; absent on a platform that
   * connects no plans.
   */
  startConnect?(
    kind: SubscriptionKind,
    subject: string | null,
    options: { keep: LinkKeep; clientId: string | null; chatgptSignIn: ChatGPTSignIn },
  ): Promise<LinkConnect>;
  /** Which `keep` modes this platform allows for each kind right now, in order. */
  keeps: LinkKeeps;
  /**
   * Take and delete unexpired pending secrets for these `app`-kept plans or
   * keys of `clientId`, recording each plan's delivered refresh token hash.
   */
  takePendingCredentials?(clientId: string, credentialIds: readonly string[]): Promise<LinkCredentialMap>;
  /** SHA-256 hex digest of the last refresh token delivered for an `app`-kept plan; null if none. */
  deliveredRefreshHash?(credentialId: string): Promise<string | null>;
  /**
   * Atomically update an `app`-kept plan's delivered refresh token hash when it
   * still equals `expectedHash`. False when another process rotated it first.
   */
  compareAndSwapRefreshHash?(
    credentialId: string,
    expectedHash: string | null,
    nextHash: string,
  ): Promise<boolean>;
  /** Optional injected fetch for provider OAuth refresh calls. */
  oauthFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** See `LinkApprovalPage.devices`. */
  devices?(subject: string): Promise<LinkDevice[]>;
  /** See `LinkApprovalPage.accountName`. */
  accountName?(subject: string): Promise<string | null>;
  /** See `LinkApprovalPage.pairDevice`. */
  pairDevice?(subject: string): Promise<LinkDevicePairing>;
  /** Revoke one of the user's computers, which leaves Link; false when they have none by that id. */
  removeDevice?(subject: string, deviceId: string): Promise<boolean>;
  /**
   * Name one of the user's computers; an empty name goes back to what the
   * computer calls itself. False for a computer that is not theirs.
   */
  renameDevice?(subject: string, deviceId: string, name: string): Promise<boolean>;
  /** See `LinkApprovalPage.completeConnect`; absent on a platform that connects no plans. */
  completeConnect?(subject: string | null, session: string, authorizationResponse: string): Promise<LinkPlanAdded | null>;
  /** Delete one of the user's plans or keys; false when they have none by that id. */
  removePlan(subject: string, credentialId: string): Promise<boolean>;
  /** Optional. Receive each step of Link for product analytics (see LinkEvent). */
  track?(event: LinkEvent): void;
};

export function linkPlatform(linkStore: LinkStore, users: LinkUsers): LinkPlatform {
  // Analytics never fail a Link request.
  const track = (event: LinkEvent) => {
    try {
      users.track?.(event);
    } catch {
      // Dropped.
    }
  };
  const store = users.track === undefined ? linkStore : trackedStore(linkStore, track);
  const protocol = linkGrants(store);

  // A plan a computer stopped reporting stays in its grants, with its limit,
  // and is back when the computer reports it again; until then a grant is
  // shown and changed as if it had only the plans and keys that exist.
  const withPlans = (grant: LinkGrantRecord, existing: ReadonlySet<string>): LinkGrantRecord => ({
    ...grant,
    credentialIds: grant.credentialIds.filter((id) => existing.has(id)),
    limits: grant.limits.filter((limit) => existing.has(limit.credentialId)),
  });
  const existingPlans = async (grants: readonly LinkGrantRecord[]) =>
    new Set((await users.plansWithIds([...new Set(grants.flatMap((grant) => grant.credentialIds))])).map((plan) => plan.id));
  // The grant as shown, and its plans that are missing now.
  const splitPlans = async (grant: LinkGrantRecord) => {
    const existing = await existingPlans([grant]);
    return { shown: withPlans(grant, existing), missing: grant.credentialIds.filter((id) => !existing.has(id)) };
  };

  // A live grant of this user's; null for anyone else's.
  const ownGrant = async (subject: string | null, grantId: string) => {
    const grant = await store.grant(grantId);
    return grant !== null && (subject === null || grant.subject === subject) ? grant : null;
  };

  // A grant's budget windows and each granted plan or key's spend this month.
  const standings = async (grant: LinkGrantRecord, known?: LinkSubscription[], now = new Date()): Promise<{
    budget: LinkBudgetStanding[];
    spend: LinkSpend[];
  }> => {
    const [uses, plans] = await Promise.all([
      store.budgetUses(grant.id, usesSince(grant.budget, now)),
      known ?? users.plansWithIds(grant.credentialIds),
    ]);
    return {
      budget: budgetStandings(grant.budget, uses, now).map((standing) => ({
        ...standing,
        resetsAt: standing.resetsAt?.toISOString() ?? null,
      })),
      spend: grantSpend(grant.credentialIds, grant.limits, uses, plans, now),
    };
  };

  const publicGrant = ({ subject: _, ...grant }: LinkGrantRecord): LinkGrant => ({
    ...grant,
    endpoint: grant.clientId === LINK_PERSONAL_CLIENT_ID,
  });

  const grantDetail = async (grant: LinkGrantRecord): Promise<LinkGrantDetail> => {
    const subscriptions = await users.plansWithIds(grant.credentialIds);
    return {
      id: grant.id,
      ...(grant.subscriptionBlocked && { subscriptionBlocked: true }),
      clientId: grant.clientId,
      appName: grant.appName,
      endpoint: grant.clientId === LINK_PERSONAL_CLIENT_ID,
      createdAt: grant.createdAt,
      ...(await standings(grant, subscriptions)),
      subscriptions,
      routers: await users.routers?.(grant.id) ?? [],
    };
  };

  const takesLocal = async (clientId: string) => {
    const app = await store.appRecord(clientId);
    return app !== null && appServes(app, { provider: "local", keptBy: "device" });
  };
  const managedGrant = async (grant: LinkGrantRecord): Promise<LinkManagedGrant> => ({
    ...publicGrant(grant),
    ...(users.deviceOnboarding && grant.clientId !== LINK_PERSONAL_CLIENT_ID && {
      canShareLocal: !grant.subscriptionBlocked && await takesLocal(grant.clientId)
        && !(await users.plansWithIds(grant.credentialIds)).some(localChatGPT),
    }),
    spend: (await standings(grant)).spend,
  });

  // An app shares only plans and keys kept where it lets sign-ins be kept.
  const requireKeptForApp = async (clientId: string, plans: readonly LinkSubscription[]) => {
    const app = await store.appRecord(clientId);
    const refused = plans.find((plan) => app === null || !appServes(app, plan));
    if (refused === undefined) return;
    if (app === null) throw new HttpError(400, "Unknown app.", "invalid_client");
    if (refused.provider === "local") throw new HttpError(400, `${app.name} does not take local models.`, "inference_not_allowed");
    if (app.inference === "local") throw new HttpError(400, `${app.name} takes only local models.`, "inference_not_allowed");
    throw new HttpError(400, `${app.name} does not allow plans or keys kept ${keptWhere(refused.keptBy)}.`, "keep_not_allowed");
  };

  // The app, when it lets sign-ins be kept this way; HttpError(400) otherwise.
  const requireAppKeep = async (clientId: string, keep: LinkKeep) => {
    const app = await store.appRecord(clientId);
    if (app === null) throw new HttpError(400, "Unknown app.", "invalid_client");
    if (app.inference === "local") throw new HttpError(400, `${app.name} takes only local models.`, "inference_not_allowed");
    if (!app.keepModes.includes(keep)) {
      throw new HttpError(400, `${app.name} does not allow sign-ins kept ${keptWhere(keep)}.`, "keep_not_allowed");
    }
    return app;
  };

  // Plans and keys the user can grant to `clientId`, and limits only on them.
  // An `app`-kept plan belongs to one app and cannot be shared with another or
  // with a personal endpoint.
  const ownedCredentials = async (
    subject: string,
    credentialIds: readonly string[],
    limits: readonly LinkLimit[] = [],
    clientId?: string,
  ) => {
    const plans = await users.plans(subject);
    const byId = new Map(plans.map((plan) => [plan.id, plan]));
    if (
      credentialIds.length === 0
      || !credentialIds.every((id) => {
        const plan = byId.get(id);
        return plan !== undefined && (!users.deviceOnboarding || plan.provider === "local" || plan.provider === "api_key") && (plan.keptBy !== "app" || (clientId !== undefined && plan.appClientId === clientId));
      })
    ) {
      throw new HttpError(400, "Choose one or more of your connected plans or API keys.", "invalid_request");
    }
    requireLimitsFit(limits, credentialIds, plans);
    return [...new Set(credentialIds)].sort();
  };

  // The one user a key acts for: endpoints are personal, so an operator key
  // that manages everyone cannot make one.
  const endpointOwner = async (apiKey: string): Promise<string> => {
    const subject = await users.manager(apiKey);
    if (subject === null) {
      throw new HttpError(403, "Use your personal key: an endpoint serves one user's plans.", "permission_denied");
    }
    return subject;
  };

  const ownEndpoint = async (subject: string | null, grantId: string) => {
    const grant = await ownGrant(subject, grantId);
    return grant !== null && grant.clientId === LINK_PERSONAL_CLIENT_ID ? grant : null;
  };

  const checkAdditions = (grant: LinkGrantRecord, plans: readonly LinkSubscription[]) => {
    if (!users.deviceOnboarding || grant.clientId === LINK_PERSONAL_CLIENT_ID) return;
    if (plans.some((plan) => !grant.credentialIds.includes(plan.id) && !shareableDevicePlan(plan))) {
      throw new HttpError(400, "Choose an online local model in Dari for Mac.", "invalid_request");
    }
  };

  // A grant's new plans, checked, with the limits of the plans it keeps; its
  // missing plans stay. One it no longer shares keeps no limit.
  const plansOf = async (grant: LinkGrantRecord, credentialIds: readonly string[]) => {
    if (grant.subject === null) {
      throw new HttpError(400, "This grant has no user whose plans it could share.", "invalid_request");
    }
    if (users.deviceOnboarding && (await users.plansWithIds(grant.credentialIds)).some(localChatGPT)) {
      throw new HttpError(400, "Disconnect and approve a new connection to change accounts.", "invalid_request");
    }
    const { missing } = await splitPlans(grant);
    const granted = await ownedCredentials(
      grant.subject,
      credentialIds.filter((id) => !missing.includes(id)),
      [],
      grant.clientId,
    );
    // What it newly shares; one it shares already stays until the user drops it.
    const added = new Set(granted.filter((id) => !grant.credentialIds.includes(id)));
    if (added.size > 0) {
      const additions = (await users.plans(grant.subject)).filter((plan) => added.has(plan.id));
      if (additions.length !== added.size) throw new HttpError(400, "A selected plan is no longer available.", "invalid_request");
      checkAdditions(grant, additions);
      await requireKeptForApp(grant.clientId, additions);
    }
    const kept = [...new Set([...granted, ...missing])].sort();
    return { credentialIds: kept, limits: grant.limits.filter((limit) => kept.includes(limit.credentialId)) };
  };
  const setPlans = async (grant: LinkGrantRecord, credentialIds: readonly string[]) =>
    await store.updateGrant(grant.id, await plansOf(grant, credentialIds));
  // New limits on the plans a grant shows, checked; a missing plan keeps its own.
  const saveLimits = async (grant: LinkGrantRecord, limits: readonly LinkLimit[]) => {
    const { shown, missing } = await splitPlans(grant);
    requireLimitsFit(limits, shown.credentialIds, await users.plansWithIds(shown.credentialIds));
    return await store.updateGrant(grant.id, {
      limits: [...limits, ...grant.limits.filter((limit) => missing.includes(limit.credentialId))],
    });
  };

  const newKey = (): { key: string; issue: LinkTokenIssue } => {
    const key = linkSecret(TOKEN_PREFIX.key);
    return { key, issue: { tokenHash: linkHash(key), kind: "key", expiresAt: null } };
  };


  const revoke = (grantId: string) => store.revokeGrant(grantId, "user", Date.now());

  // Remove one of the user's plans or keys; false for one that is not theirs.
  const removePlan = async (subject: string, credentialId: string): Promise<boolean> => {
    const plan = (await users.plans(subject)).find((candidate) => candidate.id === credentialId);
    if (plan === undefined) return false;
    // Removed first: a computer that is off or refuses leaves every app as it
    // was. An app still holding the plan after a later failure no longer shows it.
    if (!(await users.removePlan(subject, credentialId))) return false;
    track({ name: "link.plan_removed", subject, clientId: null, session: null, properties: planProperties(plan) });
    // Every app loses it, and a grant left with nothing ends.
    for (const grant of await store.grants(subject)) {
      if (!grant.credentialIds.includes(credentialId)) continue;
      const left = grant.credentialIds.filter((id) => id !== credentialId);
      if (left.length === 0) await revoke(grant.id);
      else if (!grant.subscriptionBlocked) {
        await store.updateGrant(grant.id, {
          credentialIds: left,
          limits: grant.limits.filter((limit) => limit.credentialId !== credentialId),
        });
      }
    }
    return true;
  };

  // See `LinkApprovalPage.removeDevice`.
  const removeDevice = async (subject: string, deviceId: string): Promise<boolean> => {
    const device = (await users.devices?.(subject))?.find((candidate) => candidate.id === deviceId);
    if (device === undefined || users.removeDevice === undefined) return false;
    if (device.online) {
      for (const plan of await users.plans(subject)) {
        if (plan.device?.id !== deviceId) continue;
        try {
          await removePlan(subject, plan.id);
        } catch (error) {
          // The computer refused or went off: that plan stays signed in on it, as on one
          // that is off, and the computer still leaves Link. Half removed is worse.
          if (!(error instanceof HttpError)) throw error;
          if (error.code === "link_device_offline") break;
        }
      }
    }
    return await users.removeDevice(subject, deviceId);
  };

  return {
    httpRedirectHosts: users.httpRedirectHosts ?? [],
    keeps: users.keeps,
    ...(users.oauthFetch === undefined ? {} : { oauthFetch: users.oauthFetch }),
    approval: {
      ...(users.deviceOnboarding && { deviceOnboarding: users.deviceOnboarding }),
      track,
      sessionSecret: () => users.sessionSecret(),
      ...(users.signIn === undefined ? {} : { signIn: users.signIn }),
      keyProviders: users.keyProviders,
      keeps: users.keeps,
      subscriptions: (subject) => users.plans(subject),
      async app(clientId) {
        const record = await store.appRecord(clientId);
        if (record === null) return null;
        const { clientSecretHash: _, ...app } = record;
        return app;
      },
      async addKey(subject, provider, apiKey, options) {
        if (!users.keyProviders.some((candidate) => candidate.id === provider)) {
          throw new HttpError(400, "Choose a provider to add a key for.", "invalid_request");
        }
        const keep = options?.keep ?? "dari";
        const clientId = options?.clientId ?? null;
        if (keep === "device" || !(users.keeps.api_key ?? []).includes(keep)) {
          throw new HttpError(400, "API keys cannot be kept that way here.", "keep_unavailable");
        }
        if (keep === "app" && clientId === null) {
          throw new HttpError(400, "App-kept API keys require an app.", "invalid_request");
        }
        if (clientId !== null) await requireAppKeep(clientId, keep);
        return await users.addKey(subject, provider, apiKey, { keep, clientId });
      },
      startConnect: async (kind, subject, clientId, keep) => {
        const allowed = users.keeps[kind] ?? [];
        const chosen = keep ?? allowed[0];
        if (users.deviceOnboarding || users.startConnect === undefined || chosen === undefined || !allowed.includes(chosen)) throw noPlansHere();
        if (chosen === "app" && clientId === null) {
          throw new HttpError(400, "App-kept plans require an app.", "invalid_request");
        }
        const app = clientId === null ? null : await requireAppKeep(clientId, chosen);
        return await users.startConnect(kind, subject, {
          keep: chosen,
          clientId,
          chatgptSignIn: app?.chatgptSignIn ?? "chatgpt",
        });
      },
      ...(users.devices === undefined ? {} : { devices: users.devices }),
      ...(users.accountName === undefined ? {} : { accountName: users.accountName }),
      ...(users.pairDevice === undefined ? {} : { pairDevice: users.pairDevice }),
      ...(users.removeDevice === undefined ? {} : { removeDevice }),
      completeConnect: async (subject, session, response) => {
        if (users.deviceOnboarding || users.completeConnect === undefined) throw noPlansHere();
        return await users.completeConnect(subject, session, response);
      },
      remove: removePlan,
      async grant(subject, grantId) {
        const grant = await ownGrant(subject, grantId);
        return grant === null ? null : publicGrant((await splitPlans(grant)).shown);
      },
      async share(subject, grantId, credentialIds) {
        const grant = await ownGrant(subject, grantId);
        return grant !== null && (await setPlans(grant, [...grant.credentialIds, ...credentialIds]));
      },
      async approve(request) {
        const plans = await users.plans(request.subject);
        const byId = new Map(plans.map((plan) => [plan.id, plan]));
        if (
          request.credentialIds.length === 0
          || !request.credentialIds.every((id) => {
            const plan = byId.get(id);
            if (!plan) return false;
            if (!users.deviceOnboarding) return plan.keptBy !== "app" || plan.appClientId === request.clientId;
            if (request.grantId !== undefined) return plan.provider === "local" || plan.provider === "api_key";
            return shareableDevicePlan(plan) || (users.deviceOnboarding.chatgpt && localChatGPT(plan)
              && plan.device?.online === true && !plan.needsReconnect && !plan.unavailableUntil
              && !request.budget.length && !request.limits.length && request.credentialIds.length === 1);
          })
        ) {
          throw new HttpError(400, "Choose one or more connected subscriptions.", "invalid_request");
        }
        const selected = request.credentialIds.map((id) => byId.get(id)!);
        if (users.deviceOnboarding && request.grantId !== undefined) {
          const current = await ownGrant(request.subject, request.grantId);
          if (!current || current.subscriptionBlocked || current.clientId !== request.clientId) throw new HttpError(400, "Unknown grant.", "invalid_request");
          if ((await users.plansWithIds(current.credentialIds)).some(localChatGPT)) {
            throw new HttpError(400, "Disconnect before changing a ChatGPT connection.", "invalid_request");
          }
          checkAdditions(current, selected);
        }
        await requireKeptForApp(request.clientId, selected);
        requireLimitsFit(request.limits, request.credentialIds, plans);
        const app = await store.appRecord(request.clientId);
        if (app === null || !registeredRedirect(app.redirectUris, request.redirectUri)) {
          throw new HttpError(400, "Unknown app or redirect URI.", "invalid_client");
        }
        if (users.deviceOnboarding && selected.some(localChatGPT) && !nativeChatGPTClient(app, request.redirectUri)) {
          throw new HttpError(400, "Use a native app with a loopback redirect for ChatGPT.", "invalid_request");
        }
        const code = linkSecret(LINK_CODE_PREFIX);
        const now = Date.now();
        const grantId = await store.saveGrant({
          ...(request.grantId === undefined ? {} : { grantId: request.grantId }),
          subject: request.subject,
          clientId: request.clientId,
          redirectUri: request.redirectUri,
          codeHash: linkHash(code),
          codeChallenge: request.codeChallenge,
          codeExpiresAt: now + LINK_CODE_TTL_MS,
          ...(request.keepOrder === undefined ? {} : { keepOrder: request.keepOrder }),
          credentialIds: [...new Set(request.credentialIds)].sort(),
          budget: request.budget,
          limits: request.limits,
          now,
        });
        if (grantId === null) throw new HttpError(400, "That connection no longer exists.", "invalid_request");
        return { code };
      },
      async connections(subject) {
        const grants = await store.grants(subject);
        // One lookup for every grant's plans, not one per grant per use.
        const plans = await users.plansWithIds([...new Set(grants.flatMap((grant) => grant.credentialIds))]);
        // One grant, and one step of it, at a time: a hosted store holds a pooled connection per call.
        const existing = new Set(plans.map((plan) => plan.id));
        return await inSeries(grants, async (stored) => {
          const grant = withPlans(stored, existing);
          const shared = plans.filter((plan) => grant.credentialIds.includes(plan.id));
          const { byModel: _, ...usage } = await protocol.usage(grant.id, { tags: {} });
          const standing = await standings(grant, shared);
          return {
            id: grant.id,
            ...(grant.subscriptionBlocked && { subscriptionBlocked: true }),
            clientId: grant.clientId,
            appName: grant.appName,
            endpoint: grant.clientId === LINK_PERSONAL_CLIENT_ID,
            createdAt: grant.createdAt,
            ...standing,
            subscriptions: shared,
            usage,
          };
        });
      },
      async disconnect(subject, grantId) {
        return (await ownGrant(subject, grantId)) !== null && (await revoke(grantId));
      },
      async setLimits(subject, grantId, limits) {
        const grant = await ownGrant(subject, grantId);
        if (grant === null) return false;
        return await saveLimits(grant, limits);
      },
    },
    async registerApp({ apiKey, name, redirectUris, confidential, keepModes, inference }) {
      if (apiKey === undefined && !users.openRegistration) {
        throw new HttpError(401, "Register with a Dari API key, so the app belongs to an organization.", "authentication_error");
      }
      if (users.deviceOnboarding && ((inference && inference !== "local") || (keepModes && keepModes.join() !== "device"))) {
        throw new HttpError(400, "Managed Link accepts device connections only.", "invalid_client_metadata");
      }
      const { record, clientSecret } = newLinkApp({
        name,
        redirectUris,
        confidential: confidential === true,
        ...(users.deviceOnboarding ? { keepModes: ["device"] } : keepModes === undefined ? {} : { keepModes }),
        // Local models by default, where the platform reaches users' computers.
        inference: inference ?? (users.deviceOnboarding || Object.values(users.keeps).some((allowed) => allowed?.includes("device")) ? "local" : "cloud"),
      });
      await users.registerApp(record, apiKey);
      track({
        name: "link.app_registered",
        subject: null,
        clientId: record.clientId,
        session: null,
        properties: {
          app_name: record.name,
          via: apiKey === undefined ? "open" : "api",
          confidential: record.confidential,
          keep_modes: record.keepModes,
          inference: record.inference,
        },
      });
      const { clientSecretHash: _, ...app } = record;
      return { ...app, ...(clientSecret === undefined ? {} : { clientSecret }) };
    },
    async app(clientId) {
      const record = await store.appRecord(clientId);
      if (record === null) return null;
      const { clientSecretHash: _, ...app } = record;
      return app;
    },
    async authenticateClient(request) {
      const { clientSecretHash: _, ...app } = await protocol.authenticateClient(request);
      return app;
    },
    exchangeCode: (request) => protocol.exchangeCode(request),
    refresh: (request) => protocol.refresh(request),
    exchangeToken: (request) => protocol.exchangeToken(request),
    revokeToken: (request) => protocol.revokeToken(request),
    async grantForRefreshToken(request) {
      await protocol.authenticateClient(request);
      const record = await store.tokenRecord(linkHash(request.refreshToken));
      if (
        record === null
        || record.kind !== "refresh"
        || record.clientId !== request.clientId
        || record.revokedAt !== null
        || record.rotatedAt !== null
        || !record.usable
      ) {
        throw new HttpError(400, "The refresh token is invalid or revoked.", "invalid_grant");
      }
      const grant = await store.grant(record.grantId);
      if (grant === null) throw new HttpError(400, "The refresh token is invalid or revoked.", "invalid_grant");
      return grantDetail(grant);
    },
    async takePendingCredentials(clientId, credentialIds) {
      if (users.takePendingCredentials === undefined || credentialIds.length === 0) return {};
      return await users.takePendingCredentials(clientId, credentialIds);
    },
    async deliveredRefreshHash(credentialId) {
      if (users.deliveredRefreshHash === undefined) return null;
      return await users.deliveredRefreshHash(credentialId);
    },
    async compareAndSwapRefreshHash(credentialId, expectedHash, nextHash) {
      if (users.compareAndSwapRefreshHash === undefined) return false;
      return await users.compareAndSwapRefreshHash(credentialId, expectedHash, nextHash);
    },
    async grant(accessToken) {
      const { id } = await protocol.parentGrant(accessToken);
      const grant = await store.grant(id);
      // Revoked since the token was read.
      if (grant === null) throw linkGrantRevoked(null, null);
      return grantDetail(grant);
    },
    async usage({ accessToken, ...query }) {
      const { id } = await protocol.parentGrant(accessToken);
      // Read before the rows, so a request recorded in between is counted.
      const completeThrough = users.completeThrough(id);
      return { ...(await protocol.usage(id, query)), completeThrough };
    },
    async grants(apiKey) {
      const subject = await users.manager(apiKey);
      const grants = await store.grants(subject);
      const existing = await existingPlans(grants);
      return await inSeries(grants, (grant) => managedGrant(withPlans(grant, existing)));
    },
    async plans(apiKey) {
      return await users.plans(await endpointOwner(apiKey));
    },
    async devices(apiKey) {
      return await users.devices?.(await endpointOwner(apiKey)) ?? [];
    },
    async renameDevice({ apiKey, deviceId, name }) {
      return await users.renameDevice?.(await endpointOwner(apiKey), deviceId, name) ?? false;
    },
    async removeDevice({ apiKey, deviceId }) {
      return await removeDevice(await endpointOwner(apiKey), deviceId);
    },
    async removePlan({ apiKey, credentialId }) {
      return await removePlan(await endpointOwner(apiKey), credentialId);
    },
    async addKey({ apiKey, provider, key }) {
      const subject = await endpointOwner(apiKey);
      if (!users.keyProviders.some((candidate) => candidate.id === provider)) {
        throw new HttpError(400, `No API keys for ${provider}; key_providers lists those there are.`, "invalid_request_error", "provider");
      }
      if (!(users.keeps.api_key ?? []).includes("dari")) {
        throw new HttpError(400, "Dari-kept API keys are not enabled here.", "keep_unavailable");
      }
      const { credentialId } = await users.addKey(subject, provider, key, { keep: "dari", clientId: null });
      const added = (await users.plans(subject)).find((plan) => plan.id === credentialId);
      if (added === undefined) throw new Error(`Added API key ${credentialId} is not among the user's plans.`);
      return added;
    },
    async createEndpoint({ apiKey, name, credentialIds, limits }) {
      const subject = await endpointOwner(apiKey);
      const granted = await ownedCredentials(subject, credentialIds, limits, LINK_PERSONAL_CLIENT_ID);
      const { key, issue } = newKey();
      const grantId = await store.createEndpoint({
        subject,
        name: endpointName(name),
        credentialIds: granted,
        limits,
        key: issue,
        now: Date.now(),
      });
      const grant = await store.grant(grantId);
      if (grant === null) throw new Error("A new endpoint's grant was not stored.");
      track(grantEvent("link.endpoint_created", grant));
      return { grant: await managedGrant(grant), key };
    },
    async updateGrant({ apiKey, grantId, name, credentialIds }) {
      const grant = await ownGrant(await users.manager(apiKey), grantId);
      if (grant === null) return false;
      if (name !== undefined && grant.clientId !== LINK_PERSONAL_CLIENT_ID) {
        throw new HttpError(400, "Only an endpoint takes a name: an app's grant is named for its app.", "invalid_request");
      }
      // Checked in full before one write, so a refused plan list leaves the name as it was.
      return await store.updateGrant(grantId, {
        ...(name === undefined ? {} : { name: endpointName(name) }),
        ...(credentialIds === undefined ? {} : await plansOf(grant, credentialIds)),
      });
    },
    async issueEndpointKey({ apiKey, grantId }) {
      const subject = await endpointOwner(apiKey);
      if ((await ownEndpoint(subject, grantId)) === null) return null;
      const { key, issue } = newKey();
      const now = Date.now();
      const result = await store.issueTokens({ grantId, tokens: [issue], now, forgetBefore: now - LINK_TOKEN_RETENTION_MS });
      return result === "ok" ? key : null;
    },
    async setLimits({ apiKey, grantId, limits }) {
      const subject = await users.manager(apiKey);
      const grant = await ownGrant(subject, grantId);
      if (grant === null) return false;
      return await saveLimits(grant, limits);
    },
    async setBudget({ apiKey, grantId, budget }) {
      const subject = await users.manager(apiKey);
      return (await ownGrant(subject, grantId)) !== null && (await store.updateGrant(grantId, { budget }));
    },
    async revokeGrant({ apiKey, grantId }) {
      const subject = await users.manager(apiKey);
      return (await ownGrant(subject, grantId)) !== null && (await revoke(grantId));
    },
  };
}

/**
 * The store, telling `track` of each grant its app's code exchange makes live
 * and each grant that ends, by whichever rule ends it.
 */
function trackedStore(store: LinkStore, track: (event: LinkEvent) => void): LinkStore {
  const tracked: LinkStore = Object.create(store);
  tracked.redeemCode = async (request) => {
    const grantId = await store.redeemCode(request);
    if (grantId !== null) {
      // Read after the tokens are stored, so the app is not kept waiting.
      void Promise.resolve(store.grant(grantId))
        .then((grant) => grant !== null && track(grantEvent("link.connected", grant)))
        .catch(() => undefined);
    }
    return grantId;
  };
  tracked.revokeGrant = async (grantId, by, now) => {
    const grant = await Promise.resolve(store.grant(grantId)).catch(() => null);
    const revoked = await store.revokeGrant(grantId, by, now);
    if (revoked && grant !== null) track(grantEvent("link.disconnected", grant, { by }));
    return revoked;
  };
  return tracked;
}

/** How analytics name a plan or key: `plan` (its kind, or `api_key`) and `key_provider`. */
export function planProperties(plan: Pick<LinkSubscription, "provider" | "apiKeyProvider">): LinkEvent["properties"] {
  return { plan: plan.provider, key_provider: plan.apiKeyProvider ?? null };
}

function grantEvent(name: LinkEvent["name"], grant: LinkGrantRecord, properties: LinkEvent["properties"] = {}): LinkEvent {
  return {
    name,
    subject: grant.subject,
    clientId: grant.clientId,
    session: null,
    properties: {
      grant_id: grant.id,
      app_name: grant.appName,
      endpoint: grant.clientId === LINK_PERSONAL_CLIENT_ID,
      plan_count: grant.credentialIds.length,
      ...properties,
    },
  };
}

/**
 * A new app: its client id, and for a confidential one a client secret,
 * returned this once, of which only the hash is kept. Every app is made here,
 * whichever way it registers (hosted Dari's console included).
 */
export function newLinkApp(request: {
  name: string;
  redirectUris: string[];
  confidential: boolean;
  keepModes?: LinkKeep[];
  inference?: LinkInference;
}): {
  record: LinkAppRecord;
  clientSecret?: string;
} {
  const secret = request.confidential ? newLinkClientSecret() : null;
  const record: LinkAppRecord = {
    clientId: `lnk_${randomUUID().replaceAll("-", "")}`,
    name: request.name,
    redirectUris: request.redirectUris,
    confidential: secret !== null,
    clientSecretHash: secret?.hash ?? null,
    keepModes: request.keepModes ?? [...DEFAULT_KEEP],
    // Only local models unless it asks for subscriptions and keys too.
    inference: request.inference ?? "local",
  };
  return { record, ...(secret === null ? {} : { clientSecret: secret.secret }) };
}

/**
 * Limits only on the grant's plans and keys, and a share of quota only on a
 * plan. A plan may still carry dollars a month, as limits did before shares;
 * the apps offer a share for a plan that has none.
 */
function requireLimitsFit(limits: readonly LinkLimit[], credentialIds: readonly string[], plans: readonly LinkSubscription[]): void {
  if (!limits.every((limit) => credentialIds.includes(limit.credentialId))) {
    throw new HttpError(400, "Set limits only on the plans and keys the grant shares.", "invalid_request");
  }
  for (const limit of limits) {
    const key = plans.find((plan) => plan.id === limit.credentialId)?.apiKeyProvider !== undefined;
    if (key && limit.monthlyUsd === undefined) {
      throw new HttpError(400, "Limit an API key with monthly_usd; max_percent is for plans.", "invalid_request");
    }
  }
}

/** A confidential app's client secret, and the hash that is kept of it. */
export function newLinkClientSecret(): { secret: string; hash: string } {
  const secret = linkSecret(LINK_CLIENT_SECRET_PREFIX);
  return { secret, hash: linkHash(secret) };
}

/**
 * The grant a link token serves a request for: null when the key is no link
 * token. Its plans and keys at their limit are left out, and `limited` says
 * why for the providers they serve. Throws the 401 a dead
 * token gets, and the 424 a grant at its budget, or with every plan and key at
 * its limit, gets until it serves again.
 */
export async function linkTokenGrant(
  store: LinkStore,
  users: Pick<LinkUsers, "plansWithIds">,
  token: string,
  now = new Date(),
): Promise<ActiveLinkGrant | null> {
  const auth = await linkGrants(store).authenticate(token, now);
  if (auth === null) return null;
  if (auth.status === "expired") throw linkTokenExpired();
  if (auth.status === "revoked") throw linkGrantRevoked(auth.revokedBy, auth.revokedAt);
  const { grant } = auth;
  if (grant.localOnly) throw new HttpError(403, "Run ChatGPT on the connected Mac.", "local_execution_required");
  if (grant.budget.length === 0 && grant.limits.length === 0) return grant;
  const uses = await store.budgetUses(grant.id, usesSince(grant.budget, now));
  const back = overBudgetUntil(budgetStandings(grant.budget, uses, now));
  if (back !== undefined) throw linkUnavailableError(budgetExhausted(back));
  if (grant.limits.length === 0) return grant;
  const plans = grant.limits.some((limit) => limit.maxPercent !== undefined)
    ? await users.plansWithIds(grant.limits.map((limit) => limit.credentialId))
    : [];
  const reached = grantSpend(grant.credentialIds, grant.limits, uses, plans, now).filter((entry) => entry.reached);
  if (reached.length === 0) return grant;
  const credentialIds = new Set([...grant.credentialIds].filter((id) => !reached.some((entry) => entry.credentialId === id)));
  if (credentialIds.size === 0) {
    throw linkUnavailableError(limitsReached(new Date(Math.min(...reached.map((entry) => Date.parse(entry.resetsAt!))))));
  }
  // What the plans and keys left out serve, so a request for their models
  // says why rather than that the grant has none.
  const known = plans.length > 0 ? plans : await users.plansWithIds(reached.map((entry) => entry.credentialId));
  const limited = userLimitsReached(reached.flatMap((spend) => {
    const plan = known.find((candidate) => candidate.id === spend.credentialId);
    return plan === undefined ? [] : [{ plan, spend }];
  }));
  return { ...grant, credentialIds, limited };
}

function noPlansHere(): HttpError {
  return new HttpError(400, "Plans of that kind cannot be connected here.", "invalid_request");
}

function endpointName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 120) {
    throw new HttpError(400, "Name the endpoint, in 120 characters or fewer.", "invalid_request");
  }
  return trimmed;
}

// Each item in turn, so a store that holds a connection per call holds one at a time.
async function inSeries<T, R>(items: readonly T[], each: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (const item of items) results.push(await each(item));
  return results;
}

// Where a sign-in kept this way lives, for a refusal.
function keptWhere(keep: LinkKeep): string {
  return keep === "device" ? "on the user's computer" : keep === "app" ? "by the app" : "by Dari";
}
