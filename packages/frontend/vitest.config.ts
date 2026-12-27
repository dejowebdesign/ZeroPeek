import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'jsdom',
    // Install an in-memory localStorage/sessionStorage before the tests run
    // (see vitest.setup.ts). jsdom's storage is undefined in this runner and
    // Node's built-in localStorage needs --localstorage-file; without it 40
    // storage-based tests fail at `localStorage.clear()`.
    setupFiles: ['./vitest.setup.ts'],
  },
});
