#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveDshHome } = require('./workspace.cjs');

/**
 * Cross-platform installer for standalone Skill mode (`~/.dsh/skills/edge-agent`
 * or `~/.agents/skills/edge-agent`).
 *
 * Note: When installed as a native DSH bundle plugin (`dsh plugin add ...`),
 * the bundled skill provider registers `edge-agent` automatically and this script
 * is not needed.
 */
function parseCliOptions(argv) {
  const opts = {
    target: 'dsh',
    dshHome: '',
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length);
    else if (arg === '--dsh-home' && argv[i + 1]) opts.dshHome = argv[++i];
    else if (arg.startsWith('--dsh-home=')) opts.dshHome = arg.slice('--dsh-home='.length);
  }
  return opts;
}

function installSkill(options = {}) {
  const packageRoot = options.packageRoot || path.resolve(__dirname, '..');
  const cliPath = path.join(packageRoot, 'edge-agent.cjs');
  const sourceSkill = path.join(packageRoot, '.agents', 'skills', 'edge-agent', 'SKILL.md');

  if (!fs.existsSync(cliPath)) {
    throw new Error(`CLI entry not found: ${cliPath}`);
  }
  if (!fs.existsSync(sourceSkill)) {
    throw new Error(`SKILL.md not found: ${sourceSkill}`);
  }

  const targetKind = options.target || 'dsh';
  let skillDir;
  if (targetKind === 'agents') {
    skillDir = path.join(os.homedir(), '.agents', 'skills', 'edge-agent');
  } else if (targetKind === 'dsh') {
    const dshHome = options.dshHome ? path.resolve(options.dshHome) : resolveDshHome(process.env);
    skillDir = path.join(dshHome, 'skills', 'edge-agent');
  } else {
    throw new Error(`Unsupported --target "${targetKind}". Use "dsh" or "agents".`);
  }

  fs.mkdirSync(skillDir, { recursive: true });
  const destSkill = path.join(skillDir, 'SKILL.md');
  const destCliPath = path.join(skillDir, 'cli-path.txt');

  fs.copyFileSync(sourceSkill, destSkill);
  fs.writeFileSync(destCliPath, `${cliPath}\n`, 'utf8');

  let depsInstalled = false;
  try {
    require.resolve('@playwright/cli/package.json', { paths: [packageRoot] });
    depsInstalled = true;
  } catch {
    depsInstalled = false;
  }

  return {
    ok: true,
    target: targetKind,
    skillDir,
    skillFile: destSkill,
    cliPathFile: destCliPath,
    cliPath,
    depsInstalled,
    warning: depsInstalled ? null : `Dependencies missing in ${packageRoot}. Run "npm ci" before invoking the CLI.`,
  };
}

if (require.main === module) {
  try {
    const opts = parseCliOptions(process.argv.slice(2));
    const result = installSkill(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Installed edge-agent skill to: ${result.skillDir}`);
      console.log(`Recorded CLI path: ${result.cliPath}`);
      if (result.warning) {
        console.warn(`Warning: ${result.warning}`);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  installSkill,
  parseCliOptions,
};
