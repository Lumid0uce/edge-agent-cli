'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { resolveNodeExecutable } = require('./node-exe.cjs');
const { resolveWorkspaceDir, ensureWorkspaceDir } = require('./workspace.cjs');

/**
 * Read installed Edge version from its Chromium version folder next to msedge.exe (Windows).
 * Avoids slow PowerShell invocations.
 *
 * @param {string} exePath
 */
function readWindowsEdgeVersion(exePath) {
  try {
    const dir = path.dirname(exePath);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const versions = entries
      .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 4; i += 1) {
          if (pa[i] !== pb[i]) return pb[i] - pa[i];
        }
        return 0;
      });
    return versions[0] || null;
  } catch {
    return null;
  }
}

/**
 * Detect installed Microsoft Edge binaries across Windows, macOS, and Linux.
 * @param {NodeJS.ProcessEnv} [env]
 */
function detectEdgeInstallations(env = process.env) {
  const found = [];
  const seen = new Set();
  const add = (channel, exePath, version) => {
    const normalized = path.normalize(exePath);
    if (seen.has(normalized.toLowerCase())) return;
    seen.add(normalized.toLowerCase());
    found.push({ channel, path: normalized, ...(version ? { version } : {}) });
  };

  if (process.platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA,
    ].filter(Boolean);
    const channels = [
      { channel: 'msedge', rel: path.join('Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { channel: 'msedge-beta', rel: path.join('Microsoft', 'Edge Beta', 'Application', 'msedge.exe') },
      { channel: 'msedge-dev', rel: path.join('Microsoft', 'Edge Dev', 'Application', 'msedge.exe') },
      { channel: 'msedge-canary', rel: path.join('Microsoft', 'Edge SxS', 'Application', 'msedge.exe') },
    ];
    for (const root of roots) {
      for (const item of channels) {
        const candidate = path.join(root, item.rel);
        if (fs.existsSync(candidate)) {
          add(item.channel, candidate, readWindowsEdgeVersion(candidate));
        }
      }
    }
  } else if (process.platform === 'darwin') {
    const apps = [
      { channel: 'msedge', file: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { channel: 'msedge-beta', file: '/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta' },
      { channel: 'msedge-dev', file: '/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev' },
      { channel: 'msedge-canary', file: '/Applications/Microsoft Edge Canary.app/Contents/MacOS/Microsoft Edge Canary' },
    ];
    for (const item of apps) {
      if (fs.existsSync(item.file)) {
        add(item.channel, item.file, null);
      }
    }
  } else {
    const bins = [
      { channel: 'msedge', cmd: 'microsoft-edge' },
      { channel: 'msedge', cmd: 'microsoft-edge-stable' },
      { channel: 'msedge-beta', cmd: 'microsoft-edge-beta' },
      { channel: 'msedge-dev', cmd: 'microsoft-edge-dev' },
    ];
    for (const item of bins) {
      try {
        const resolved = execFileSync('which', [item.cmd], { encoding: 'utf8', timeout: 3000 }).trim();
        if (resolved && fs.existsSync(resolved)) {
          add(item.channel, resolved, null);
        }
      } catch {
        // Not installed on PATH.
      }
    }
  }

  return found;
}

/**
 * Resolve Playwright CLI client internals if installed.
 * @param {string} packageRoot
 */
function loadPlaywrightCli(packageRoot) {
  const rootRequire = createRequire(path.join(packageRoot, 'package.json'));
  let cliPkgPath;
  try {
    cliPkgPath = rootRequire.resolve('@playwright/cli/package.json');
  } catch (error) {
    return {
      ok: false,
      error: `@playwright/cli is not installed in ${packageRoot}. Run "npm ci" (or "pnpm install") in the package directory.`,
      cause: error instanceof Error ? error.message : String(error),
    };
  }

  const cliPkg = rootRequire(cliPkgPath);
  const playwrightRequire = createRequire(cliPkgPath);
  let coreVersion = null;
  try {
    coreVersion = playwrightRequire('playwright-core/package.json').version;
  } catch {
    coreVersion = null;
  }

  try {
    const programPath = playwrightRequire.resolve('playwright-core/lib/tools/cli-client/program');
    const programMod = playwrightRequire(programPath);
    const cliClientDir = path.dirname(programPath);

    const loadSibling = (fileName) => {
      try {
        return playwrightRequire(path.join(cliClientDir, fileName));
      } catch {
        return null;
      }
    };

    const registryMod = loadSibling('registry.js');
    const sessionMod = loadSibling('session.js');
    const helpData = loadSibling('help.json');
    const channelSessionsMod = loadSibling('channelSessions.js');
    return {
      ok: true,
      cliVersion: cliPkg.version,
      coreVersion,
      programMod,
      registryMod,
      sessionMod,
      helpData,
      channelSessionsMod,
    };
  } catch (error) {
    return {
      ok: false,
      cliVersion: cliPkg.version,
      coreVersion,
      error: `Failed to load playwright-core CLI internals: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Run a comprehensive environment and session health check.
 *
 * @param {{ packageRoot: string, workspaceDir?: string, env?: NodeJS.ProcessEnv, packageVersion?: string }} options
 */
async function runDoctor(options) {
  const env = options.env || process.env;
  const packageRoot = options.packageRoot;
  const workspaceDir = resolveWorkspaceDir(env, { workspaceDir: options.workspaceDir });
  const issues = [];
  const warnings = [];
  const hints = [];

  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  const nodeExec = resolveNodeExecutable(env);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    issues.push(`Node.js >= 20 is required (current: ${process.versions.node}).`);
  }
  if (nodeExec.useElectronAsNode) {
    warnings.push('Standalone node executable not found; falling back to Electron with ELECTRON_RUN_AS_NODE=1.');
  }

  const edgeInstallations = detectEdgeInstallations(env);
  const hasStableEdge = edgeInstallations.some((item) => item.channel === 'msedge');
  if (edgeInstallations.length === 0) {
    issues.push('Microsoft Edge installation was not detected on this machine.');
  } else if (!hasStableEdge) {
    warnings.push(`Stable Microsoft Edge not found; detected channels: ${edgeInstallations.map((e) => e.channel).join(', ')}.`);
  }

  let workspaceWritable = false;
  let workspaceError = null;
  try {
    ensureWorkspaceDir(workspaceDir, packageRoot);
    fs.accessSync(workspaceDir, fs.constants.W_OK);
    workspaceWritable = true;
  } catch (error) {
    workspaceError = error instanceof Error ? error.message : String(error);
    issues.push(`Workspace directory is not writable (${workspaceDir}): ${workspaceError}`);
  }

  const pw = loadPlaywrightCli(packageRoot);
  if (!pw.ok) {
    issues.push(pw.error);
  }

  const openSessions = [];
  let channelSessions = [];
  let taskTabs = null;
  const inspectedTask = typeof options.task === 'string' && options.task.trim() !== '' ? options.task.trim() : null;

  if (pw.ok && pw.registryMod && pw.sessionMod && workspaceWritable) {
    try {
      // Scope process.chdir strictly around the synchronous createClientInfo() call
      // so concurrent async tools / edge_doctor calls never observe a mutated host cwd.
      let clientInfo;
      const prevCwd = process.cwd();
      try {
        process.chdir(workspaceDir);
        clientInfo = pw.registryMod.createClientInfo();
      } finally {
        try {
          process.chdir(prevCwd);
        } catch {
          // Ignore restore failure.
        }
      }
      const registry = await pw.registryMod.Registry.load();
      const entries = registry.entries(clientInfo);
      for (const entry of entries) {
        const session = new pw.sessionMod.Session(entry);
        const alive = await session.canConnect();
        if (!alive) continue;
        const cfg = session.config;
        openSessions.push({
          name: session.name,
          status: 'open',
          browser: cfg.browser?.launchOptions?.channel ?? cfg.browser?.browserName ?? null,
          headed: cfg.browser ? !cfg.browser.launchOptions?.headless : null,
          persistent: Boolean(cfg.cli?.persistent),
          attached: Boolean(cfg.attached),
          compatible: session.isCompatible(clientInfo),
        });
        if (inspectedTask && session.name === inspectedTask && session.isCompatible(clientInfo)) {
          try {
            const tabRes = await session.run(clientInfo, { _: ['tab-list'] }, { raw: false, json: true });
            taskTabs = JSON.parse(tabRes.text);
          } catch {
            taskTabs = null;
          }
        }
      }
      if (pw.channelSessionsMod?.listChannelSessions) {
        const discovered = await pw.channelSessionsMod.listChannelSessions();
        channelSessions = discovered
          .filter((item) => /msedge/i.test(item.channel || ''))
          .map((item) => ({
            channel: item.channel,
            userDataDir: item.userDataDir,
            extensionInstalled: Boolean(item.extensionInstalled),
            cdpAvailable: Boolean(item.endpoint),
          }));
      }
    } catch (error) {
      warnings.push(`Session inspection partially failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (channelSessions.some((s) => s.extensionInstalled)) {
    hints.push('Playwright Extension detected in Edge: you can attach to existing tabs with `attach --extension=msedge`.');
  } else if (channelSessions.some((s) => s.cdpAvailable)) {
    hints.push('Edge remote debugging endpoint detected: you can attach to existing tabs with `attach --cdp=msedge`.');
  } else if (hasStableEdge) {
    hints.push('To attach to already-open personal Edge tabs, install Playwright Extension or enable edge://inspect/#remote-debugging.');
  }

  return {
    ok: issues.length === 0,
    version: options.packageVersion || null,
    platform: process.platform,
    node: {
      version: process.versions.node,
      executable: nodeExec.command,
      source: nodeExec.source,
      electronHost: Boolean(process.versions.electron),
      useElectronAsNode: nodeExec.useElectronAsNode,
    },
    playwright: pw.ok
      ? { ok: true, cliVersion: pw.cliVersion, coreVersion: pw.coreVersion }
      : { ok: false, error: pw.error },
    edge: {
      found: edgeInstallations.length > 0,
      stableFound: hasStableEdge,
      installations: edgeInstallations,
    },
    workspace: {
      dir: workspaceDir,
      writable: workspaceWritable,
      ...(workspaceError ? { error: workspaceError } : {}),
    },
    sessions: openSessions,
    ...(inspectedTask ? { task: inspectedTask, taskTabs } : {}),
    attachableEdgeChannels: channelSessions,
    issues,
    warnings,
    hints,
  };
}

/**
 * Render doctor JSON as a concise human-readable report.
 * @param {Awaited<ReturnType<typeof runDoctor>>} report
 */
function formatDoctorText(report) {
  const lines = [];
  lines.push(`Edge Agent Doctor: ${report.ok ? 'READY' : 'ISSUES FOUND'}${report.version ? ` (v${report.version})` : ''}`);
  lines.push(`- Node.js: v${report.node.version} (${report.node.executable} [${report.node.source}])`);
  lines.push(
    report.playwright.ok
      ? `- Playwright CLI: v${report.playwright.cliVersion} (core v${report.playwright.coreVersion || 'unknown'})`
      : `- Playwright CLI: MISSING (${report.playwright.error})`,
  );
  if (report.edge.found) {
    for (const item of report.edge.installations) {
      lines.push(`- Edge (${item.channel}): ${item.path}${item.version ? ` [v${item.version}]` : ''}`);
    }
  } else {
    lines.push('- Edge: NOT FOUND');
  }
  lines.push(`- Workspace: ${report.workspace.dir} (${report.workspace.writable ? 'writable' : 'NOT WRITABLE'})`);
  lines.push(`- Active sessions: ${report.sessions.length ? report.sessions.map((s) => `${s.name}${s.attached ? ' (attached)' : ''}`).join(', ') : 'none'}`);
  if (report.attachableEdgeChannels.length) {
    for (const ch of report.attachableEdgeChannels) {
      lines.push(`- Attachable ${ch.channel}: extension=${ch.extensionInstalled ? 'yes' : 'no'}, cdp=${ch.cdpAvailable ? 'yes' : 'no'}`);
    }
  }
  for (const issue of report.issues) lines.push(`! ISSUE: ${issue}`);
  for (const warning of report.warnings) lines.push(`~ WARN: ${warning}`);
  for (const hint of report.hints) lines.push(`i HINT: ${hint}`);
  return lines.join('\n');
}

module.exports = {
  detectEdgeInstallations,
  loadPlaywrightCli,
  runDoctor,
  formatDoctorText,
};
