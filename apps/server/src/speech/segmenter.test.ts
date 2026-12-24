import { assert, describe, it } from '@effect/vitest';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Option from 'effect/Option';
import { makeSegmenter, type Piece } from './segmenter.ts';
import { makeWav } from './transcribe.ts';

const FRAME_16K = 1600 * 2; // bytes in 0.1 s after resampling

function frame(level: number) {
    const buffer = Buffer.alloc(2400 * 2);
    for (let i = 0; i < 2400; i++) buffer.writeInt16LE(Math.round(level * Math.sin(i / 10)), i * 2);
    return buffer;
}

function collect() {
    const push = makeSegmenter();
    const segments: Uint8Array[] = [];
    const pieces: Piece[] = [];
    const add = (chunk?: Uint8Array) => {
        const piece = push(chunk);
        if (!piece) return;
        pieces.push(piece);
        segments.push(piece.pcm);
    };
    const feed = (level: number, count: number) => {
        for (let i = 0; i < count; i++) add(frame(level));
    };
    /** Undefined while nobody can know it. */
    const goesOn = () =>
        pieces.map(({ goesOn }) => {
            const exit = Effect.runSyncExit(
                Effect.flatten(
                    Effect.map(
                        Deferred.poll(goesOn),
                        Option.getOrElse(() => Effect.succeed(undefined))
                    )
                )
            );
            return Exit.isSuccess(exit) ? exit.value : assert.fail('it never fails');
        });
    return { segments, add, feed, goesOn };
}

describe('makeSegmenter', () => {
    it('gives nothing for silence and short noises', () => {
        const { segments, feed } = collect();
        feed(0, 50);
        feed(8000, 2);
        feed(0, 50);
        assert.strictEqual(segments.length, 0);
    });

    it('gives one segment for speech then a pause, including the moment before it', () => {
        const { segments, feed } = collect();
        feed(0, 20);
        feed(8000, 10);
        feed(0, 20);
        assert.strictEqual(segments.length, 1);
        // 2 quiet frames of lead-in + 10 spoken + 7 of closing silence
        const length = segments[0]?.length ?? 0;
        assert.isBelow(Math.abs(length - 19 * FRAME_16K), 100, `got ${length / FRAME_16K} frames`);
    });

    it('does not split a sentence at a short pause', () => {
        const { segments, feed } = collect();
        feed(8000, 10);
        feed(0, 5);
        feed(8000, 10);
        feed(0, 10);
        assert.strictEqual(segments.length, 1);
    });

    it('gives what was said so far when it is asked in the middle of a sentence, and nothing without speech', () => {
        const segment = makeSegmenter();
        for (let i = 0; i < 20; i++) segment(frame(0));
        assert.isNull(segment());
        for (let i = 0; i < 10; i++) assert.isNull(segment(frame(8000)));
        const length = segment()?.pcm.length ?? 0;
        // 2 quiet frames of lead-in + 10 spoken
        assert.isBelow(Math.abs(length - 12 * FRAME_16K), 100, `got ${length / FRAME_16K} frames`);
        assert.isNull(segment());
    });

    it('still cuts sound without any pause into pieces', () => {
        const { segments, feed } = collect();
        feed(8000, 650);
        assert.strictEqual(segments.length, 2);
        assert.strictEqual(segments[0]?.length, 300 * FRAME_16K);
    });

    it('cuts very long speech in its longest gap, and loses nothing', () => {
        const { segments, feed, goesOn } = collect();
        feed(8000, 240);
        feed(0, 1);
        feed(8000, 20);
        feed(0, 3);
        feed(8000, 36);
        assert.deepStrictEqual(goesOn(), [true]);
        feed(8000, 30);
        feed(0, 12);
        // In the middle of the three quiet frames.
        assert.deepStrictEqual(
            segments.map(({ length }) => length / FRAME_16K),
            [263, 1 + 36 + 30 + 7]
        );
        assert.deepStrictEqual(goesOn(), [true, false]);
    });

    it('gives no piece of silence when very long speech ends right at the limit', () => {
        const { segments, feed, goesOn } = collect();
        feed(8000, 296);
        feed(0, 30);
        assert.strictEqual(segments.length, 1);
        assert.deepStrictEqual(goesOn(), [false]);
    });

    it('tells whether the speaker goes on after a pause', () => {
        const { add, feed, goesOn } = collect();
        feed(8000, 10);
        feed(0, 11);
        assert.deepStrictEqual(goesOn(), [undefined]);
        // A click is no speech, and the pause begins again.
        feed(8000, 1);
        feed(0, 11);
        assert.deepStrictEqual(goesOn(), [undefined]);
        feed(8000, 3);
        assert.deepStrictEqual(goesOn(), [true]);
        feed(8000, 5);
        feed(0, 12);
        assert.deepStrictEqual(goesOn(), [true, false]);

        // Who asks for the rest does not wait for more.
        feed(8000, 5);
        feed(0, 8);
        add();
        assert.deepStrictEqual(goesOn(), [true, false, false]);
        feed(8000, 5);
        add();
        assert.deepStrictEqual(goesOn(), [true, false, false, false]);
    });

    it('tells with every chunk whether it takes the sound for speech', () => {
        const heard: boolean[] = [];
        const push = makeSegmenter(isSpeech => heard.push(isSpeech));
        const feed = (level: number, count: number) => {
            heard.length = 0;
            for (let i = 0; i < count; i++) push(frame(level));
            return heard;
        };
        assert.deepStrictEqual(feed(0, 2), [false, false]);
        // Too quiet to be turned into text.
        assert.deepStrictEqual(feed(100, 4), [false, false, false, false]);
        assert.deepStrictEqual(feed(8000, 4), [false, false, true, true]);
        // A short pause does not end it.
        assert.notInclude(feed(0, 5), false);
        assert.isFalse(feed(0, 5).at(-1));
    });

    it('does not mix two sources', () => {
        const speaker = collect();
        const microphone = collect();
        for (let i = 0; i < 10; i++) {
            speaker.add(frame(8000));
            microphone.add(frame(0));
        }
        speaker.feed(0, 10);
        microphone.feed(0, 10);
        assert.strictEqual(speaker.segments.length, 1);
        assert.strictEqual(microphone.segments.length, 0);
    });

    it('keeps no reference to a chunk the caller reuses', () => {
        const fresh = collect();
        const reused = collect();
        const buffer = new Uint8Array(4802); // one sample over, so there is a remainder to carry
        for (const level of [...Array<number>(10).fill(8000), ...Array<number>(10).fill(0)]) {
            const chunk = Buffer.concat([frame(level), Buffer.from([1, 2])]);
            fresh.add(chunk);
            buffer.set(chunk);
            reused.add(buffer);
            buffer.fill(0x55);
        }
        assert.strictEqual(fresh.segments.length, 1);
        assert.deepStrictEqual(reused.segments, fresh.segments);
    });
});

describe('makeWav', () => {
    it('describes 16 kHz mono audio', () => {
        const wav = Buffer.from(makeWav(new Uint8Array(3200)));
        assert.strictEqual(wav.length, 44 + 3200);
        assert.strictEqual(wav.toString('latin1', 0, 4), 'RIFF');
        assert.strictEqual(wav.readUInt16LE(22), 1);
        assert.strictEqual(wav.readUInt32LE(24), 16000);
        assert.strictEqual(wav.readUInt32LE(40), 3200);
    });
});
