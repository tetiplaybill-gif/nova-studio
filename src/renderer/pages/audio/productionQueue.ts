/** Stop before issuing the next potentially billable request. Do not retry an ambiguous failure. */
export async function runProductionQueue<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  run: (item: T) => Promise<R>,
  completed: (item: T, result: R) => void
) {
  for (const item of items) {
    if (signal.aborted) return
    const result = await run(item)
    if (signal.aborted) return
    completed(item, result)
  }
}
