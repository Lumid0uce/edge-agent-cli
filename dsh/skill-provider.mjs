import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const SKILL_NAME = 'edge-agent';
export const BUNDLED_SKILL_RANK = 600;
export const SKILL_PROVIDER_NAME = 'edge-agent-cli-bundled-skill';

const SKILL_URL = new URL('../.agents/skills/edge-agent/SKILL.md', import.meta.url);
const SKILL_RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('../.agents/skills/edge-agent/', import.meta.url)),
};
const SKILL_INVOCATION = { modelInvocable: true, userInvocable: true };
const FALLBACK_DESCRIPTION =
  'Operate Microsoft Edge semantically via `edge_browser` / `edge_doctor` (DSH native tools) or Edge Agent CLI, using snapshots, element refs, tabs, persistent sessions, and authorized existing Edge tabs.';

/**
 * Parse flat YAML frontmatter from `SKILL.md` (handles both LF and CRLF).
 * @param {string} source
 */
export function parseSkillDocument(source) {
  const newline = source.startsWith('---\r\n') ? '\r\n' : '\n';
  const opening = `---${newline}`;
  if (!source.startsWith(opening)) {
    return { fields: {}, body: source };
  }
  const closing = `${newline}---${newline}`;
  const end = source.indexOf(closing, opening.length);
  if (end === -1) {
    return { fields: {}, body: source };
  }
  const fields = {};
  for (const line of source.slice(opening.length, end).split(newline)) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/u.exec(line);
    if (!match) continue;
    const value = match[2].trim().replace(/^(['"])([\s\S]*)\1$/u, '$2');
    if (value !== '') fields[match[1]] = value;
  }
  return { fields, body: source.slice(end + closing.length) };
}

async function loadSkillDocument(signal) {
  const source = await readFile(SKILL_URL, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  const { fields, body } = parseSkillDocument(source);
  return {
    candidate: {
      name: SKILL_NAME,
      description: fields.description ?? FALLBACK_DESCRIPTION,
      ...(fields.whenToUse !== undefined ? { whenToUse: fields.whenToUse } : {}),
      invocation: SKILL_INVOCATION,
      provider: SKILL_PROVIDER_NAME,
      source: 'bundled',
      resourceBase: SKILL_RESOURCE_BASE,
      rank: BUNDLED_SKILL_RANK,
      locator: SKILL_URL,
      path: fileURLToPath(SKILL_URL),
      metadata: fields,
    },
    content: body,
  };
}

/**
 * DSH Skill Provider (rank 600 — user overrides in `~/.dsh/skills` or
 * `~/.agents/skills` at rank 500 naturally take precedence when present).
 */
export const skillProvider = {
  name: SKILL_PROVIDER_NAME,
  async list(options = {}) {
    const { candidate } = await loadSkillDocument(options.signal);
    return [candidate];
  },
  async get(selected, options = {}) {
    if (selected.name !== SKILL_NAME) return undefined;
    const { candidate, content } = await loadSkillDocument(options.signal);
    return { ...candidate, content };
  },
};

/**
 * Register the bundled skill with DSH (supports both `registerProvider` on DSH
 * 0.2/0.3+ and legacy `register` fallback).
 */
export function registerBundledSkill(ctx) {
  const attach = (skills) => {
    if (!skills) return;
    if (typeof skills.registerProvider === 'function') {
      return skills.registerProvider(() => skillProvider);
    }
    if (typeof skills.register === 'function') {
      // Legacy fallback: load asynchronously and register static skill content.
      loadSkillDocument()
        .then(({ candidate, content }) => {
          skills.register({
            name: candidate.name,
            description: candidate.description,
            source: SKILL_PROVIDER_NAME,
            content,
          });
        })
        .catch((error) => {
          ctx.logger?.warn?.(`edge-agent: failed to register legacy skill: ${error?.message ?? error}`);
        });
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (skillCtx) => {
      attach(skillCtx.skills);
    });
    return;
  }

  const skills = typeof ctx.get === 'function' ? ctx.get('skills') : ctx.skills;
  attach(skills);
}
