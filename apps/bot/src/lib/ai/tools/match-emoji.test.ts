import { describe, expect, test } from 'bun:test';
import { unlike } from './match-emoji';

const RED = 'ff0000'.repeat(9);
const BLUE = '0000ff'.repeat(9);

describe('unlike', () => {
  test('orders the same picture first, then the same shape in another colour', () => {
    const wanted = `f0f0f0f0f0f0f0f0${RED}`;
    const same = unlike(wanted, wanted);
    const recoloured = unlike(wanted, `f0f0f0f0f0f0f0f0${BLUE}`);
    const other = unlike(wanted, `0f0f0f0f0f0f0f0f${BLUE}`);
    expect(same).toBe(0);
    expect(recoloured).toBeGreaterThan(same);
    expect(other).toBeGreaterThan(recoloured);
  });
});
