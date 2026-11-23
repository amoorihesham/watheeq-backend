import { expect, test } from 'vitest';

// Throwaway: proves the PR check turns red on a failing test. Never merged.
test('ci canary', () => {
  expect(1).toBe(2);
});
