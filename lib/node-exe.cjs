'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveDshHome } = require('./workspace.cjs');

/**
 * Check whether `filePath` looks like a real Node.js executable on disk.
 * @param {string | undefined} filePath
 */
function isNodeExecutable(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    return /^node(\.exe)?$/i.test(path.basename(filePath));
  } catch {
    return false;
  }
}

/**
 * Resolve a real Node.js executable for spawning `edge-agent.cjs` and Playwright
 * CLI daemons safely — especially when hosted inside DSH Desktop (Electron),
 * where `process.execPath` points to the Electron binary instead of `node.exe`.
 *
 * Returns `{ command, useElectronAsNode, source }`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveNodeExecutable(env = process.env) {
  const fromEnv = env.EDGE_AGENT_NODE;
  if (isNodeExecutable(fromEnv)) {
    return { command: fromEnv, useElectronAsNode: false, source: 'env' };
  }

  if (!process.versions.electron && isNodeExecutable(process.execPath)) {
    return { command: process.execPath, useElectronAsNode: false, source: 'process' };
  }

  const isWin = process.platform === 'win32';
  const candidates = [];

  // 1. DSH managed primary runtime Node binary (Desktop / CLI installs).
  const dshHome = resolveDshHome(env);
  candidates.push({
    file: isWin
      ? path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'node.exe')
      : path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node'),
    source: 'dsh-runtime',
  });

  if (process.versions.electron && process.execPath) {
    const appDir = path.dirname(process.execPath);
    candidates.push({
      file: isWin
        ? path.join(appDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'node.exe')
        : path.join(appDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node'),
      source: 'dsh-app-runtime',
    });
  }

  // 2. PATH lookup.
  try {
    const locator = isWin ? 'where.exe' : 'which';
    const out = execFileSync(locator, ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    for (const line of String(out || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) candidates.push({ file: trimmed, source: 'path' });
    }
  } catch {
    // PATH may not include node in GUI Electron hosts.
  }

  // 3. Common OS install paths.
  if (isWin) {
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env.LOCALAPPDATA || '';
    candidates.push(
      { file: path.join(programFiles, 'nodejs', 'node.exe'), source: 'standard' },
      { file: localAppData ? path.join(localAppData, 'Programs', 'nodejs', 'node.exe') : '', source: 'standard' },
      { file: path.join(programFilesX86, 'nodejs', 'node.exe'), source: 'standard' },
    );
  } else {
    candidates.push(
      { file: '/usr/local/bin/node', source: 'standard' },
      { file: '/opt/homebrew/bin/node', source: 'standard' },
      { file: '/usr/bin/node', source: 'standard' },
    );
  }

  for (const candidate of candidates) {
    if (isNodeExecutable(candidate.file)) {
      return { command: candidate.file, useElectronAsNode: false, source: candidate.source };
    }
  }

  // Final fallback: run Electron itself in Node-only mode so it never launches a GUI window.
  return {
    command: process.execPath,
    useElectronAsNode: Boolean(process.versions.electron),
    source: 'electron-fallback',
  };
}

/**
 * Build child process environment aligned with `resolveNodeExecutable`.
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {{ useElectronAsNode: boolean }} nodeInfo
 */
function buildNodeSpawnEnv(baseEnv, nodeInfo) {
  const env = { ...baseEnv };
  if (nodeInfo.useElectronAsNode) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

module.exports = {
  isNodeExecutable,
  resolveNodeExecutable,
  buildNodeSpawnEnv,
};
