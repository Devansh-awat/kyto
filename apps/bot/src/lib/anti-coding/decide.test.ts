import { describe, expect, test } from 'bun:test';
import { CODING_THRESHOLD, isCodingWork } from './decide';

describe('isCodingWork', () => {
  test('lets through anything under the threshold', () => {
    expect(isCodingWork(0.13)).toBe(false);
    expect(isCodingWork(CODING_THRESHOLD - 0.01)).toBe(false);
  });

  test('fails open when Jev could not answer', () => {
    expect(isCodingWork(null)).toBe(false);
  });

  test('flags anything at or over the threshold', () => {
    expect(isCodingWork(CODING_THRESHOLD)).toBe(true);
    expect(isCodingWork(0.97)).toBe(true);
  });
});
