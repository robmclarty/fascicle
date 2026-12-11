#!/usr/bin/env node
/**
 * Hold lookouts.yaml against the repo with whatever command the environment
 * names.
 *
 * lookouts.yaml lists the decisions in this repo that decay, such as "every
 * runtime dependency stays free of known advisories". This repo ships no tool
 * that reads the file. LOOKOUTS_CHECK holds the command that does, and it is
 * run through the shell from the repo root, so it can be any program with any
 * arguments. The check passes or fails as that command does.
 *
 * With LOOKOUTS_CHECK unset the check says that it checked nothing and
 * passes, so a clone or a CI runner that has no such tool keeps a green gate.
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function main() {
  const command = (process.env['LOOKOUTS_CHECK'] ?? '').trim();
  if (command.length === 0) {
    console.log('check-lookouts: LOOKOUTS_CHECK is unset, so nothing was checked.');
    console.log('Set it to the command that reads lookouts.yaml to turn this check on.');
    return;
  }

  console.log(`check-lookouts: running ${command}`);
  const result = spawnSync(command, { cwd: REPO_ROOT, shell: true, stdio: 'inherit' });
  if (result.error !== undefined) {
    console.error(`check-lookouts: could not run the LOOKOUTS_CHECK command: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    const how = result.status === null ? `was stopped by ${result.signal}` : `exited ${result.status}`;
    console.error(`check-lookouts: the LOOKOUTS_CHECK command ${how}: ${command}`);
    process.exit(1);
  }
}

main();
