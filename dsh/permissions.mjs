const GATED_TOOL = 'edge_browser';
const READONLY_META_ACTIONS = new Set(['list', 'doctor', 'diagnose']);
const MAX_PENDING_GRANTS = 256;

function resolveAsk(ctx, exec, askReason, settingsKey) {
  const presets = typeof ctx.get === 'function' ? ctx.get('permissionPresets') : undefined;
  if (exec.agent !== undefined) {
    try {
      if (presets?.current?.(exec.agent.session) === 'danger-full-access') {
        return 'bypass';
      }
    } catch {
      // Fall back to explicit confirmation if host preset lookup fails.
    }
  }
  const approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined;
  if (approval === undefined) {
    return {
      kind: 'deny',
      reason: `This action requires user confirmation (edge-agent.${settingsKey} = "ask"), but no approval channel is mounted in this profile. Set edge-agent.${settingsKey} to "always" to allow it non-interactively.`,
    };
  }
  return { kind: 'ask', reason: askReason };
}

function grantKey(agentId, callId) {
  return JSON.stringify([agentId, String(callId)]);
}

/**
 * Attach DSH permission gates (`tools/pre-execute` + `tools/result`) for `edge_browser`.
 *
 * Two independent controls:
 * - `pageAccess`: controls isolated background Edge automation (defaults to `always`).
 * - `attachExistingAccess`: controls `action: "attach"` targeting the user's real
 *   logged-in Edge profile via `--extension` or `--cdp` (defaults to `ask`).
 */
export function registerPermissionGates(ctx, service) {
  if (typeof ctx.on !== 'function') return [];

  const pendingGrants = new Map();
  const disposers = [];

  const recordPendingGrant = (agentId, callId, grant) => {
    if (pendingGrants.size >= MAX_PENDING_GRANTS) {
      const oldest = pendingGrants.keys().next().value;
      if (oldest !== undefined) pendingGrants.delete(oldest);
    }
    pendingGrants.set(grantKey(agentId, callId), { ...grant, agentId });
  };

  const offPre = ctx.on('tools/pre-execute', async function (exec, next) {
    if (exec?.name !== GATED_TOOL) return next();

    const settings = service.currentSettings();
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const isListOnly = args.list_tasks === true || READONLY_META_ACTIONS.has(action);
    const agentId = exec.agent !== undefined ? String(exec.agent.id) : undefined;
    const requestedSession = (typeof args.task === 'string' && args.task.trim() !== '')
      ? args.task.trim()
      : (typeof args.session === 'string' && args.session.trim() !== '' ? args.session.trim() : undefined);

    if (settings.pageAccess === 'never') {
      return {
        kind: 'deny',
        reason: 'Microsoft Edge automation is disabled (edge-agent.pageAccess = "never").',
      };
    }

    // Attaching to (or reusing an already-attached) personal Edge browser exposes real logged-in tabs/cookies.
    const hasCode = typeof args.code === 'string' && args.code.trim() !== '';
    const isCleanupOnly = action === 'detach' || action === 'finish' || (!action && !hasCode && args.finish === true);
    const targetSession = requestedSession || (action && action !== 'nodejs' && action !== 'attach' ? settings.defaultSession : undefined);
    const targetsAttachedSession =
      !isListOnly &&
      !isCleanupOnly &&
      (action === 'attach' || (Boolean(targetSession) && service.isAttachedSession(targetSession)));

    if (targetsAttachedSession) {
      if (settings.attachExistingAccess === 'never') {
        return {
          kind: 'deny',
          reason: 'Attaching to existing personal Edge tabs is disabled (edge-agent.attachExistingAccess = "never").',
        };
      }
      const needsAttachApproval =
        settings.attachExistingAccess === 'ask' &&
        (agentId === undefined || !service.hasAttachGrant(agentId));

      if (needsAttachApproval) {
        const outcome = resolveAsk(
          ctx,
          exec,
          'First request in this session to attach to your ALREADY OPEN Microsoft Edge browser (shares your real logged-in tabs and cookies). Allow attaching for this session? (Configure via edge-agent.attachExistingAccess.)',
          'attachExistingAccess',
        );
        if (outcome !== 'bypass') {
          if (outcome.kind === 'ask' && agentId !== undefined) {
            recordPendingGrant(agentId, exec.callId, { attach: true, pageAccess: true });
          }
          return outcome;
        }
      }
    }

    // General Edge page access gate (skipped for pure read-only metadata calls).
    if (!isListOnly) {
      const needsPageApproval =
        settings.pageAccess === 'ask' &&
        (agentId === undefined || !service.hasPageAccessGrant(agentId));

      if (needsPageApproval) {
        const outcome = resolveAsk(
          ctx,
          exec,
          'First Microsoft Edge browser action in this session. Allow the agent to run background Edge for this session? (Configure via edge-agent.pageAccess.)',
          'pageAccess',
        );
        if (outcome !== 'bypass') {
          if (outcome.kind === 'ask' && agentId !== undefined) {
            recordPendingGrant(agentId, exec.callId, { pageAccess: true });
          }
          return outcome;
        }
      }
    }

    return next();
  });

  const offResult = ctx.on('tools/result', (exec, result) => {
    if (exec?.agent === undefined) return;
    const agentId = String(exec.agent.id);
    const key = grantKey(agentId, exec.callId);
    const pending = pendingGrants.get(key);
    if (!pending) return;
    pendingGrants.delete(key);

    if (result?.isError || result?.value?.status === 'failed') return;
    if (pending.pageAccess) service.grantPageAccess(agentId);
    if (pending.attach) service.grantAttach(agentId);
  });

  const offDispose = ctx.on('agent/disposed', ({ agent } = {}) => {
    if (agent?.id === undefined) return;
    const disposedId = String(agent.id);
    for (const [key, entry] of pendingGrants) {
      if (entry.agentId === disposedId) pendingGrants.delete(key);
    }
  });

  if (typeof offPre === 'function') disposers.push(offPre);
  if (typeof offResult === 'function') disposers.push(offResult);
  if (typeof offDispose === 'function') disposers.push(offDispose);
  disposers.push(() => pendingGrants.clear());
  return disposers;
}
