'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Resolve DSH home directory (matches DSH runtime convention).
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return path.resolve(fromEnv.trim());
  }
  return path.join(os.homedir(), '.dsh');
}

/**
 * Resolve the writable workspace directory that scopes Playwright CLI sessions
 * and `.playwright-cli/` artifacts.
 *
 * Keeping this outside the package directory avoids polluting git checkouts or
 * read-only `node_modules/` installs and keeps sessions persistent across upgrades.
 *
 * Priority:
 *   1. `EDGE_AGENT_HOME` / `EDGE_AGENT_WORKSPACE`
 *   2. `<DSH_HOME>/edge-agent` when `DSH_HOME` is set or `~/.dsh` exists
 *   3. `~/.edge-agent`
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ workspaceDir?: string }} [overrides]
 */
function resolveWorkspaceDir(env = process.env, overrides = {}) {
  if (typeof overrides.workspaceDir === 'string' && overrides.workspaceDir.trim() !== '') {
    return path.resolve(overrides.workspaceDir.trim());
  }
  for (const key of ['EDGE_AGENT_HOME', 'EDGE_AGENT_WORKSPACE']) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return path.resolve(value.trim());
    }
  }
  const dshHome = resolveDshHome(env);
  if ((typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '') || fs.existsSync(dshHome)) {
    return path.join(dshHome, 'edge-agent');
  }
  return path.join(os.homedir(), '.edge-agent');
}

/**
 * Ensure `<workspaceDir>/.playwright/cli.config.json` exists so Playwright CLI
 * consistently scopes its daemon registry and profiles to `workspaceDir`.
 *
 * @param {string} workspaceDir
 * @param {string} packageRoot
 */
function ensureWorkspaceDir(workspaceDir, packageRoot) {
  const pwDir = path.join(workspaceDir, '.playwright');
  fs.mkdirSync(pwDir, { recursive: true });

  const targetConfig = path.join(pwDir, 'cli.config.json');
  if (!fs.existsSync(targetConfig)) {
    let seed = '{}\n';
    try {
      const bundled = path.join(packageRoot, '.playwright', 'cli.config.json');
      if (fs.existsSync(bundled)) {
        seed = fs.readFileSync(bundled, 'utf8');
      }
    } catch {
      seed = '{}\n';
    }
    try {
      fs.writeFileSync(targetConfig, seed, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  return workspaceDir;
}

/**
 * Default directory for plugin-managed screenshots inside the workspace.
 * @param {string} workspaceDir
 */
function screenshotsDir(workspaceDir) {
  return path.join(workspaceDir, '.playwright-cli', 'screenshots');
}

module.exports = {
  resolveDshHome,
  resolveWorkspaceDir,
  ensureWorkspaceDir,
  screenshotsDir,
};
