import { assert, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Stream from 'effect/Stream';
import * as TestClock from 'effect/testing/TestClock';
import { settle } from '../../test/storage.ts';
import * as CallAudio from './CallAudio.ts';

/** Listens in the background. */
const listen = Effect.fnUntraced(function* ({ chunks }: ReturnType<typeof CallAudio.make>) {
    const heard: Uint8Array[] = [];
    const listening = yield* Effect.forkChild(Effect.flip(Stream.runForEach(chunks, chunk => Effect.sync(() => void heard.push(chunk)))));
    yield* settle;
    return { heard, listening };
});

it.effect('gives what the page sends as 0.1 s chunks', () =>
    Effect.gen(function* () {
        const audio = CallAudio.make();
        const { heard } = yield* listen(audio);
        const pcm = Uint8Array.from({ length: 9600 }, (_, index) => index % 251);
        // An odd length is not sound. What is left over must not move the rest.
        yield* audio.receive(Uint8Array.from([...pcm.subarray(0, 1000), 7]));
        yield* audio.receive(pcm.subarray(1000));
        yield* settle;
        assert.deepStrictEqual(
            heard.map(chunk => chunk.length),
            [4800, 4800]
        );
        assert.deepStrictEqual(Buffer.concat(heard), Buffer.from(pcm));
    })
);

it.effect('fails when nothing comes within 10 s, but waits for ever after the first sound', () =>
    Effect.gen(function* () {
        const silent = yield* listen(CallAudio.make());
        yield* TestClock.adjust('10 seconds');
        assert.include((yield* Fiber.join(silent.listening)).message, 'cannot be recorded');

        const audio = CallAudio.make();
        const { heard } = yield* listen(audio);
        yield* TestClock.adjust('9 seconds');
        yield* audio.receive(new Uint8Array(4800));
        yield* TestClock.adjust('10 minutes');
        yield* audio.receive(new Uint8Array(4800));
        yield* settle;
        assert.lengthOf(heard, 2);
    })
);

it.effect('gives a new session nothing from before it', () =>
    Effect.gen(function* () {
        const audio = CallAudio.make();
        yield* audio.receive(new Uint8Array(4800));
        const first = yield* listen(audio);
        yield* audio.receive(new Uint8Array(2400));
        yield* Fiber.interrupt(first.listening);
        yield* audio.receive(new Uint8Array(4800));
        const second = yield* listen(audio);
        yield* audio.receive(new Uint8Array(4800).fill(1));
        yield* settle;
        assert.deepStrictEqual(second.heard, [Buffer.alloc(4800, 1)]);
    })
);
