/**
 * Frontend test-initialization setup, run before every test file (see
 * `setupFiles` in `vitest.config.ts`).
 *
 * Why this exists (Test C of the Umbrel target load review):
 *
 * In this runner neither jsdom's `window.localStorage` nor Node's built-in
 * experimental `localStorage` is available — jsdom reports `typeof
 * window.localStorage === undefined` here, and Node only exposes its own
 * `globalThis.localStorage` when started with `--localstorage-file`, which the
 * test script does not. As a result every test that touches storage threw
 * `Cannot read properties of undefined (reading 'clear')`. This is a
 * test-environment gap, not an application-code defect: `git diff main --
 * packages/frontend` is empty, so the identical failures occur on `main`.
 *
 * The fix is the standard, minimal one: an in-memory Storage backed by a
 * `Map`, installed only when the global is missing (so a real browser storage,
 * or a future Node `--localstorage-file`, always wins). No test is weakened or
 * removed — the 40 previously-red storage tests now run against real storage.
 */
const makeStorage = () => {
  let store = new Map<string, string>();
  return {
    get length(): number {
      return store.size;
    },
    key(i: number): string | null {
      return [...store.keys()][i] ?? null;
    },
    getItem(k: string): string | null {
      return store.has(k) ? (store.get(k) as string) : null;
    },
    setItem(k: string, v: string): void {
      store.set(String(k), String(v));
    },
    removeItem(k: string): void {
      store.delete(k);
    },
    clear(): void {
      store = new Map();
    },
  };
};

const w = globalThis as unknown as { localStorage?: unknown; sessionStorage?: unknown };

if (typeof w.localStorage === 'undefined') {
  w.localStorage = makeStorage();
}
if (typeof w.sessionStorage === 'undefined') {
  w.sessionStorage = makeStorage();
}

// Vitest's jsdom exposes `window` on globalThis; mirror onto it so tests that
// reference `window.localStorage` resolve the same backing store.
const window_ = globalThis as unknown as {
  window?: { localStorage?: unknown; sessionStorage?: unknown };
};
if (window_.window) {
  if (typeof window_.window.localStorage === 'undefined') {
    window_.window.localStorage = w.localStorage;
  }
  if (typeof window_.window.sessionStorage === 'undefined') {
    window_.window.sessionStorage = w.sessionStorage;
  }
}
