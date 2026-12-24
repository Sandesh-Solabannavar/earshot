import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { leastLeft } from './Provider.ts';

const limit = (usedPercent: number | null, resetsAt: number | null) => ({ usedPercent, resetsAt });

it.effect.each<[string, Parameters<typeof leastLeft>[0], Effect.Success<ReturnType<typeof leastLeft>>]>([
    ['the one with the least left', [limit(38, 2000), limit(55, 3000)], { percentLeft: 45, resetsAt: 3000 }],
    ['the last end of all that are used up', [limit(100, 3000), limit(120, 2000)], { percentLeft: 0, resetsAt: 3000 }],
    ['no end when one of them has none', [limit(100, 3000), limit(100, null)], { percentLeft: 0, resetsAt: null }],
    ['no end for a time that is none', [limit(20, Number.NaN)], { percentLeft: 80, resetsAt: null }],
    ['not one that has renewed', [limit(100, 1000), limit(20, 2000)], { percentLeft: 80, resetsAt: 2000 }],
    ['1% for the very last bit, because 0 means used up', [limit(99.8, 2000)], { percentLeft: 1, resetsAt: 2000 }],
    ['nothing without a known percentage', [limit(null, 2000)], null],
    ['nothing without a limit', [], null],
])('gives %s', ([, limits, expected]) =>
    Effect.gen(function* () {
        yield* TestClock.setTime(1000);
        assert.deepStrictEqual(yield* leastLeft(limits), expected);
    })
);
