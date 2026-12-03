#!/usr/bin/env node
'use strict';

const { createRequire } = require('node:module');
const { version } = require('./package.json');

async function main() {
  const argv = process.argv.slice(2);
  let json = true;

  try {
    const playwrightRequire = createRequire(require.resolve('@playwright/cli/package.json'));
    const { parseArgs, program } = playwrightRequire('playwright-core/lib/tools/cli-client/program');
    const args = parseArgs(argv);
    args.json ??= true;
    json = args.json;
    args.session ||= process.env.PLAYWRIGHT_CLI_SESSION || 'edge';

    if (args._[0] === 'open') {
      args.browser ??= 'msedge';
      args.headed ??= true;
      args.persistent ??= true;
    }

    if (args._[0] === 'attach' && !args._[1] && !args.cdp && !args.endpoint) {
      if (args.extension === undefined || args.extension === true) {
        args.extension = 'msedge';
      }
    }

    // Playwright scopes its sessions to the nearest .playwright directory.
    process.chdir(__dirname);
    await program({ args, embedderVersion: version });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      console.log(JSON.stringify({ isError: true, error: message }));
    } else {
      console.error(message);
    }
    process.exitCode = 1;
  }
}

main();
