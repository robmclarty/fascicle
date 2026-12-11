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
 * The variable comes from the environment, and from the repo's .env file when
 * the environment doesn't set it, so the command can live in either place and
 * the environment wins. No other variable is read from the file.
 *
 * With LOOKOUTS_CHECK unset in both, the check says that it checked nothing
 * and passes, so a clone or a CI runner that has no such tool keeps a green
 * gate.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = join(REPO_ROOT, '.env');

/**
 * The command to run, or '' when nothing names one. The .env file is read
 * only when the environment has no LOOKOUTS_CHECK and the file exists, and
 * only that one variable is taken from it, so nothing else in the file
 * reaches the command's environment.
 */
function read_command() {
  const from_env = process.env['LOOKOUTS_CHECK'];
  if (from_env !== undefined) return from_env.trim();
  if (!existsSync(ENV_FILE)) return '';
  return (parseEnv(readFileSync(ENV_FILE, 'utf8'))['LOOKOUTS_CHECK'] ?? '').trim();
}

function main() {
  const command = read_command();
  if (command.length === 0) {
    console.log('check-lookouts: LOOKOUTS_CHECK is unset, so nothing was checked.');
    console.log('Set it in the environment or in .env to the command that reads lookouts.yaml.');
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
