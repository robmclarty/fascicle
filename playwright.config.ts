import { defineConfig, devices } from '@playwright/test';

// The viewer canvas end-to-end suite: the one place the compiled app, the
// node:http server, and a real browser meet. It runs behind checkride's opt-in
// `e2e` slot rather than in `pnpm check`, because it needs both a vite build
// and a downloaded browser; `pnpm exec playwright install chromium` is the
// one-time setup.
//
// Specs are named `*.e2e.ts` so vitest's `*.{test,spec}.ts` globs never pick
// them up: two runners over one file would each half-run it.
export default defineConfig({
  testDir: './src/viewer/__tests__/e2e',
  testMatch: '**/*.e2e.ts',
  // Screenshot baselines freeze the design language, so looping motion (the
  // LIVE dot pulse, a live segment's marquee, the halo pulse) is stilled
  // rather than raced.
  expect: { toHaveScreenshot: { animations: 'disabled' } },
  // Every baseline was taken on macOS, and another system draws its text
  // differently, so screenshots are compared only there. The rest of each
  // spec still runs.
  ignoreSnapshots: process.platform !== 'darwin',
  fullyParallel: true,
  forbidOnly: Boolean(process.env['CI']),
  retries: 0,
  reporter: [['list'], ['json', { outputFile: '.check/e2e.json' }]],
  outputDir: '.check/e2e',
  use: {
    ...devices['Desktop Chrome'],
    // The canvas design is drawn at 1440x900 and every screenshot baseline is
    // taken at that size, so another viewport would fail them all.
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium' }],
});
