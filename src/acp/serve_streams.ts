/**
 * The ACP agent's serving loop, minus the process.
 *
 * `serve_streams` is everything `serve_acp` does once the console and the
 * signals are handled: connect `acp_agent` to a pair of ndjson byte streams,
 * hold the connection until the client hangs up or `shutdown` fires, then
 * dispose the engine. It takes its streams as arguments, mirroring
 * `execute_stdio` under `run_stdio`, so the disconnect path is unit-tested
 * here and the thin glue in `serve_acp.ts` owns the real stdin and stdout.
 *
 * Closing the connection is what aborts the runs: the SDK aborts every
 * in-flight request's signal as it closes, and each prompt turn's run
 * listens on its request's signal. So by the time `closed` resolves, every
 * active run has seen its abort. The sessions then close, each once its
 * turn has settled, and run their `on_close` hooks, and only after that is
 * the engine disposed, so a hook that stops a child process isn't cut off
 * by the process ending.
 *
 * That wait has a limit, since a flow that ignores its abort never settles
 * and a hook may never return. After `CLOSE_WAIT_MS` the loop says so on
 * stderr and goes on to dispose the engine, on a closed stream and on a
 * fired `shutdown` alike, so neither a host that hangs up nor a signal ever
 * waits on a session for good.
 */

import { acp_agent_with_drain } from './acp_agent.js'
import { load_acp_sdk } from './sdk_loader.js'
import type { ServeAcpConfig } from './types.js'

type AcpServeIo = {
  /** What the client sends, as ndjson bytes; stdin under `serve_acp`. */
  readonly input: ReadableStream<Uint8Array>
  /** Where the protocol goes, as ndjson bytes; stdout under `serve_acp`. */
  readonly output: WritableStream<Uint8Array>
  /** Ends the connection from the agent's side, aborting every active run with its reason. */
  readonly shutdown?: AbortSignal | undefined
}

/** How long the loop waits for the sessions to close before it disposes the engine. */
const CLOSE_WAIT_MS = 5000

/**
 * Wait for `work`, or for `ms` to pass, whichever comes first, and say
 * whether `work` finished in time.
 */
async function finished_within(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([work.then((): true => true), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Serve the config's flow as an ACP agent over `io` until the client
 * disconnects or `io.shutdown` fires, then dispose the engine once every
 * active run has been aborted and every session has closed, or once the
 * sessions have had `CLOSE_WAIT_MS` to.
 */
export async function serve_streams<i, o>(config: ServeAcpConfig<i, o>, io: AcpServeIo): Promise<void> {
  const sdk = await load_acp_sdk()
  const { app, drained } = await acp_agent_with_drain(config)
  const connection = app.connect(sdk.ndJsonStream(io.output, io.input))
  const { shutdown } = io
  if (shutdown !== undefined) {
    // A signal can land while the SDK loads, before there is a listener to hear it.
    if (shutdown.aborted) connection.close(shutdown.reason)
    else shutdown.addEventListener('abort', () => connection.close(shutdown.reason))
  }
  await connection.closed
  if (!(await finished_within(drained, CLOSE_WAIT_MS))) {
    process.stderr.write(
      `fascicle/acp: a session was still closing ${CLOSE_WAIT_MS / 1000} seconds after the connection closed, so the agent stopped waiting for it; a flow that ignores its abort, or an on_close function that never returns, keeps a session from closing\n`,
    )
  }
  await config.engine?.dispose()
}
