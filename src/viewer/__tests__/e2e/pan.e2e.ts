import { expect, test } from '@playwright/test'
import { start_viewer } from '../../index.js'

test('a flow larger than the window pans to its last branch and resets on a new run', async ({ page }) => {
  const viewer = await start_viewer({ host: '127.0.0.1', port: 0 })
  const publish = async (run_id: string): Promise<void> => {
    const children = Array.from({ length: 16 }, (_, row) => ({
      kind: 'sequence',
      id: `row_${row}`,
      children: Array.from({ length: 19 }, (_cell, col) => ({ kind: 'step', id: `step_${row}_${col}` })),
    }))
    const structure = { kind: 'parallel', id: 'wide', children }
    const res = await fetch(`${viewer.url}/api/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
      body: JSON.stringify({ kind: 'flow_structure', structure, run_id }),
    })
    expect(res.status).toBe(200)
  }
  try {
    await publish('first')
    await page.goto(viewer.url)
    const first = page.locator('[data-node-id="step_0_0"]')
    const last = page.locator('[data-node-id="step_15_18"]')
    await expect(first).toBeInViewport()
    await expect(last).not.toBeInViewport()
    const window = page.getByRole('region', { name: 'Run canvas' })
    await page.mouse.move(900, 600)
    await page.mouse.down()
    await page.mouse.move(700, 480, { steps: 4 })
    await page.mouse.up()
    expect(await window.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([200, 120])
    await page.mouse.wheel(2000, 2000)
    await expect(last).toBeInViewport()
    await expect(first).not.toBeInViewport()
    await expect(page.getByTestId('scrubber')).toBeInViewport()
    await publish('second')
    await expect(page.getByTestId('run-id')).toHaveText('second')
    await expect(first).toBeInViewport()
    expect(await window.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([0, 0])
  } finally {
    await viewer.close()
  }
})
