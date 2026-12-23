/**
 * Work that outlives the request that started it (reading an uploaded bill). A long-running server needs nothing;
 * on Vercel the function would be frozen once the response is sent, so the entry point registers waitUntil here.
 */
let keepAlive: (work: Promise<unknown>) => void = () => {};

export function setKeepAlive(fn: (work: Promise<unknown>) => void) { keepAlive = fn; }

/** Runs the work as now, and on Vercel keeps the function alive until it settles. */
export function background<T>(work: Promise<T>): Promise<T> {
  keepAlive(work.catch(() => {}));
  return work;
}
