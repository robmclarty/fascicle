/**
 * Stryker mutation testing config.
 *
 * Invoked by checkride's opt-in `mutation` slot (and directly via
 * `pnpm check:mutation`). Incremental mode keeps re-runs cheap. The baseline at
 * `stryker.incremental.json` is gitignored, and the first run on a machine
 * writes it. No workflow runs this, so `pnpm check:all` on your own machine is
 * what holds the score.
 */
export default {
  packageManager: 'pnpm',
  testRunner: 'vitest',
  // SwiftPM links debug and release to directories, which copyFile can't copy.
  ignorePatterns: ['/native/.build'],
  plugins: ['@stryker-mutator/vitest-runner'],
  reporters: ['clear-text', 'html', 'json'],
  htmlReporter: { fileName: '.check/mutation/report.html' },
  jsonReporter: { fileName: '.check/mutation.json' },
  mutate: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/**/*.spec.ts',
    '!src/**/test/**',
    '!src/**/__tests__/**',
    // CLI entry point: process glue (stdin/stdout/exit) exercised by the
    // spawn-based contract tests in src/stdio/__tests__/e2e/, not unit tests.
    '!src/stdio/run_stdio.ts',
    // serve_acp's process glue (the console reroute, stdin and stdout, the
    // signal exit), exercised by the spawn tests in src/acp/__tests__/e2e/.
    // The serving loop and its disconnect path live in src/acp/serve_streams.ts,
    // which is mutated like any other module.
    '!src/acp/serve_acp.ts',
    // serve_a2a's process glue (the node:http server, the signal exit),
    // exercised by the spawn test in src/a2a/__tests__/e2e/. The agent it
    // serves lives in src/a2a/a2a_agent.ts and the files beside it, which are
    // mutated like any other module.
    '!src/a2a/serve_a2a.ts',
    // The search worker's shell, which hands its thread's job to search_files
    // and posts the result back. Stryker switches a mutant on in the test's
    // own thread, never inside a worker, so every decision lives in
    // src/acp/tools/search.ts, whose tests call search_files on the main
    // thread, and src/acp/__tests__/search.test.ts runs the shell through real
    // workers.
    '!src/acp/tools/search_worker.ts',
    // The fascicle-diagram bin's process glue (real streams, the EPIPE guard,
    // loading through the project's tsx), exercised by the spawn-based tests
    // in src/__tests__/diagram_bin.test.ts. The command's decisions live in
    // src/diagram_cli.ts, which is mutated like any other module.
    '!src/diagram_bin.ts',
    // The flow schema is a JSON Schema document held in a TypeScript module
    // only so tsgo can declare it (see the file's header). It was a .json file
    // until then, outside `src/**/*.ts`, and it is still data: mutating its
    // strings would score the document's wording, not any decision.
    '!src/core/flow_schema.ts',
    // The viewer canvas app keeps its logic out of its components:
    // `app/lib/*.ts` and `app/sse.ts` hold every decision and are mutated like
    // any other module, while the `.tsx` components are markup and fall outside
    // `src/**/*.ts` by construction. Mutating DOM structure under jsdom would
    // be slow noise that the Playwright screenshot suite covers better; the file
    // extension is the exclusion, and this is the ledger entry for it. The
    // Playwright specs themselves are already excluded as `src/**/__tests__/**`.
  ],
  coverageAnalysis: 'perTest',
  // Before it tries any mutant, Stryker runs the whole suite once. That takes
  // about three minutes on a quiet machine and can pass five on a busy one,
  // which is Stryker's own limit.
  dryRunTimeoutMinutes: 15,
  // No such file, on purpose. Stryker rewrites the tsconfig chain in its sandbox
  // through TypeScript's JavaScript API, which TypeScript 7 no longer ships, so
  // the rewrite crashes the run (`ts.parseConfigFileTextToJson is not a
  // function`). The vitest runner never reads those tsconfigs, and Stryker skips
  // the rewrite when it can't find the file.
  tsconfigFile: 'tsconfig.stryker-skip.json',
  incremental: true,
  incrementalFile: 'stryker.incremental.json',
  thresholds: {
    // `high` and `low` only colour the report; `break` is the only gate that
    // fails a run.
    high: 90,
    low: 86,
    // Ratchet: the full-repo score sat at 93.66% on 2026-12-10 (26,838 killed
    // and 229 timed out of 28,899 scored), so the floor of 91 leaves about 2.7
    // points of headroom.
    //
    // Only Timeout mutants can flip on a slow run, and all 229 flipping at
    // once would cost 0.79 points, so the headroom is still three times what
    // the flake surface needs. Raise the floor as a deliberate step in its own
    // commit; never lower it to make a failing run pass.
    break: 91,
  },
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
};
