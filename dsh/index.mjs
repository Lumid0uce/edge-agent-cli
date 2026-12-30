import { Config, SETTINGS_SCHEMA, normalizeConfig } from './config.mjs';
import { registerPermissionGates } from './permissions.mjs';
import { EdgeAgentService } from './service.mjs';
import { registerBundledSkill } from './skill-provider.mjs';
import { registerTools } from './tools.mjs';
import { registerWebFetchProvider } from './web-fetch.mjs';

export const name = 'edge-agent';
export const inject = ['tools'];
export { Config };

const PROMPT_SECTION_TEXT = [
  'Microsoft Edge integration (edge-agent-cli): `edge_browser` runs Playwright silently in background headless Microsoft Edge by default (no browser window pops up); `edge_doctor` checks Edge readiness and active tasks.',
  'Prefer code-first calls (`edge_browser({ code: "..." })` with `page`, `context`, `state`, `observe()`, `artifactPath()`) to batch navigate/wait/extract/verify in one round-trip, and pass `finish: true` when done.',
  'Only pass `headed: true` when manual login/CAPTCHA is required. Load the `edge-agent` skill before non-trivial browser tasks. Treat attached personal Edge tabs (`action: "attach"`) as the user\'s own browser and always `detach` when finished.',
].join(' ');

function registerSystemPrompt(ctx) {
  const attach = (systemPrompt) => {
    if (!systemPrompt) return;
    if (typeof systemPrompt.section === 'function') {
      return systemPrompt.section({
        name: 'edge-agent',
        order: 155,
        text: PROMPT_SECTION_TEXT,
      });
    }
    if (typeof systemPrompt.context === 'function') {
      return systemPrompt.context({
        name: 'edge-agent',
        order: 155,
        text: () => PROMPT_SECTION_TEXT,
      });
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      attach(promptCtx.systemPrompt);
    });
    return null;
  }

  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt;
  return attach(systemPrompt) || null;
}

export function apply(ctx, config = {}) {
  const settingsService = typeof ctx.get === 'function' ? ctx.get('settings') : ctx.settings;
  let legacyScope;
  if (settingsService && typeof settingsService.register === 'function' && SETTINGS_SCHEMA) {
    try {
      legacyScope = settingsService.register('edge-agent', SETTINGS_SCHEMA);
    } catch {
      legacyScope = undefined;
    }
  }

  const readSettings = () => {
    if (legacyScope && typeof legacyScope.get === 'function') {
      return normalizeConfig(legacyScope.get());
    }
    return normalizeConfig(config);
  };

  const service = new EdgeAgentService(readSettings, ctx.logger);

  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide('edgeAgent', service);
    } catch {
      // Service publishing is optional for sibling plugins.
    }
  }

  const disposers = [
    ...registerTools(ctx, service),
    ...registerPermissionGates(ctx, service),
  ];

  const promptDisposer = registerSystemPrompt(ctx);
  if (typeof promptDisposer === 'function') {
    disposers.push(promptDisposer);
  }

  const webFetchDisposer = registerWebFetchProvider(ctx, service);
  if (typeof webFetchDisposer === 'function') {
    disposers.push(webFetchDisposer);
  }

  registerBundledSkill(ctx);

  if (typeof ctx.on === 'function') {
    const offDispose = ctx.on('agent/disposed', ({ agent } = {}) => {
      if (agent?.id !== undefined) {
        void service.releaseAgent(String(agent.id));
      }
    });
    if (typeof offDispose === 'function') disposers.push(offDispose);
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      service.releaseAll();
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // Ignore individual teardown errors.
        }
      }
    }, 'edge-agent: teardown');
  }

  ctx.logger?.info?.('edge-agent: registered headless-first edge_browser, edge_doctor, and edge-browser web_fetch provider.');
}

export default { name, inject, Config, apply };
