#!/usr/bin/env node
/**
 * Renders SVG files to PNG with resvg, the renderer behind Zed's markdown
 * preview.
 *
 * docs/images/README.md asks that every picture is looked at in a browser and
 * in resvg before it ships, because resvg reads SVG more strictly: it ignores
 * some CSS selectors, thins a non-scaling stroke inside a scaled group, and
 * drops a text element that mixes font stacks around an ff, fi, or fl pair.
 * A browser hides all three, so this script draws what resvg draws.
 *
 * Usage: pnpm render:svg docs/images/coachman.svg [more.svg ...]
 * With no arguments it renders every SVG under docs/images/. The PNGs land in
 * .check/svg/, which git ignores, at twice the viewBox width on GitHub's dark
 * page color so the card's corners show.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(REPO_ROOT, '.check', 'svg');
const DARK_PAGE = '#0d1117';

/** Every SVG under a directory, found recursively. */
function svgs_under(dir) {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.svg'))
    .map((name) => join(dir, name))
    .toSorted();
}

/** Draws one SVG to a PNG in the output directory and returns the PNG's path. */
function render(svg_path) {
  const resvg = new Resvg(readFileSync(svg_path, 'utf8'), {
    background: DARK_PAGE,
    fitTo: { mode: 'zoom', value: 2 },
    font: { loadSystemFonts: true },
  });
  const out_path = join(OUT_DIR, `${basename(svg_path, '.svg')}.png`);
  writeFileSync(out_path, resvg.render().asPng());
  return out_path;
}

const args = process.argv.slice(2);
const targets = args.length > 0 ? args : svgs_under(join(REPO_ROOT, 'docs', 'images'));
mkdirSync(OUT_DIR, { recursive: true });
for (const target of targets) {
  console.log(relative(REPO_ROOT, render(target)));
}
