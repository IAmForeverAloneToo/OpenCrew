#!/usr/bin/env node
// Command line for the npm package:
//
//   npx opencrew install [--dry-run] [--force]
//   npx opencrew status | uninstall [--force] | runs status|pause|resume
//
// It runs scripts/install.mjs from the package, which builds the plugin from
// the package's own sources into the local OpenCode profile.
import { InstallError, main } from '../scripts/install.mjs';

main(process.argv.slice(2), { name: 'opencrew' }).catch(error => {
  console.error(error instanceof InstallError ? error.message : error?.stack ?? String(error));
  process.exitCode = 1;
});
