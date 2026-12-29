// What the slow public routes share: a query with anything unexpected in it is refused before any
// work (the CDN keeps one answer per URL, so a random extra parameter would otherwise make every
// request a new scan of the chain), and one instance does the same work once at a time.
type Entry = { at: number; body: unknown };
const kept = new Map<string, Entry>();
const running = new Map<string, Promise<unknown>>();

/** The first query parameter that is not in `known`, or that was given more than once. */
export function oddParam(req: any, known: string[]): string | undefined {
  return Object.keys(req?.query ?? {}).find(k => !known.includes(k) || Array.isArray(req.query[k]));
}

/** `build()`'s answer for `key`, at most `ms` old; asked for once however many wait. More than
 *  `max` different ones at a time are refused. */
export async function shared<T>(key: string, ms: number, build: () => Promise<T>, max = 6): Promise<T> {
  const had = kept.get(key);
  if (had && Date.now() - had.at < ms) return had.body as T;
  let p = running.get(key) as Promise<T> | undefined;
  if (!p) {
    if (running.size >= max) throw new Error("busy: try again in a few seconds");
    p = build().finally(() => running.delete(key));
    running.set(key, p);
    const mine = p;
    mine.then(body => {
      kept.set(key, { at: Date.now(), body });
      if (kept.size > 200) for (const [k, e] of kept) { if (kept.size <= 100) break; if (Date.now() - e.at > 1_000) kept.delete(k); }
    }).catch(() => {});
  }
  return p;
}
