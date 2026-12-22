/** Find where a test first holds in a sorted list, or its length if it never does. */
export function first_matching(values: readonly number[], test: (value: number) => boolean): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (test(values[middle] ?? 0)) high = middle
    else low = middle + 1
  }
  return low
}
