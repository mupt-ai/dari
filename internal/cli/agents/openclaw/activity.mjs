import { getSessionEntry, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";

// The diagnostic hook and the provider wrapper see the same model call ID.
// Join on that ID, never on a prompt or on the last session to run.
export default {
  id: 'dari-activity',
  name: 'Dari Activity',
  register(api) {
    const calls = new Map();
    api.on('model_call_started', ({ provider, callId, sessionId, sessionKey }) => {
      if (provider !== 'dari' || !sessionId || !sessionKey) return;
      const [, agentId, scope] = sessionKey.split(':');
      const kind = /:compaction:[^:]+:model:\d+$/.test(callId) ? 'compaction' : scope === 'subagent' ? 'subagent' : scope === 'cron' ? 'workflow'
        : scope === 'heartbeat' ? 'auxiliary' : 'main';
      // /new and /reset can retain the session ID but replace the lifecycle
      // revision. Never infer a parent's revision from its current entry.
      const storePath = resolveStorePath(api.config.session?.store, { agentId });
      const entry = getSessionEntry({ agentId, storePath, sessionKey });
      const current = entry?.sessionId === sessionId ? entry : undefined;
      calls.set(callId, { kind, sessionId, revision: current?.lifecycleRevision,
        parent: scope === 'subagent' ? current?.parentSessionId : undefined });
    });
    api.on('model_call_ended', ({ callId }) => { calls.delete(callId); });
    api.registerProvider({ id: 'dari', label: 'Dari', auth: [], wrapStreamFn({ streamFn }) {
      if (!streamFn) return;
      return async (model, context, options) => {
        if (!options?.requestId) return streamFn(model, context, options);
        // OpenClaw dispatches the start hook asynchronously. Don't block inference
        // waiting for a dropped diagnostic, or label an unmarked helper a turn.
        await new Promise(resolve => setImmediate(resolve));
        const call = calls.get(options.requestId);
        if (!call || call.sessionId !== options.sessionId) return streamFn(model, context, options);
        calls.delete(options.requestId);
        return streamFn(model, context, { ...options, headers: { ...options.headers,
          'x-dari-openclaw-kind': call.kind, 'x-dari-openclaw-session': call.sessionId,
          ...(call.revision ? { 'x-dari-openclaw-revision': call.revision } : {}),
          ...(call.parent ? { 'x-dari-openclaw-parent': call.parent } : {}) } });
      };
    } });
  },
};
