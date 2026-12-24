import { describe, expect, test } from 'bun:test';
import { lookOf, unlike } from './match-emoji';

const RED = 'ff0000'.repeat(9);
const BLUE = '0000ff'.repeat(9);

describe('unlike', () => {
  test('orders the same picture first, then the same shape in another colour', () => {
    const wanted = lookOf(`f0f0f0f0f0f0f0f0${RED}`);
    const same = unlike(wanted, wanted);
    const recoloured = unlike(wanted, lookOf(`f0f0f0f0f0f0f0f0${BLUE}`));
    const other = unlike(wanted, lookOf(`0f0f0f0f0f0f0f0f${BLUE}`));
    expect(same).toBe(0);
    expect(recoloured).toBeCloseTo(2 / 3);
    // Every one of the 64 edges differs too.
    expect(other).toBeCloseTo(1 + 2 / 3);
  });
});
