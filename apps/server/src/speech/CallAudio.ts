import type { AppError } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as Stream from 'effect/Stream';
import { makeChunker, noSound, SystemAudio } from './SystemAudio.ts';

// 5 s, for a moment in which nobody reads.
const MAX_WAITING = 50;

/** On Windows only Electron can record the sound of the computer, and it gives that to the page. The page sends it here. */
export class CallAudio extends Context.Service<
    CallAudio,
    {
        /** 24 kHz mono PCM16. Dropped while nobody listens to the call. */
        readonly receive: (pcm: Uint8Array) => Effect.Effect<void>;
        /** What was received since the reading began, as 0.1 s chunks. Fails when nothing comes at first. Later the page says so itself, and tries again. */
        readonly chunks: Stream.Stream<Uint8Array, AppError>;
    }
>()('earshot/speech/CallAudio') {}

export const make = () => {
    let reader: { readonly queue: Queue.Queue<Uint8Array>; readonly cut: ReturnType<typeof makeChunker> } | undefined;

    const chunks = Effect.gen(function* () {
        const mine = { queue: yield* Queue.sliding<Uint8Array>(MAX_WAITING), cut: makeChunker() };
        yield* Effect.acquireRelease(
            Effect.sync(() => void (reader = mine)),
            () => Effect.sync(() => void (reader === mine && (reader = undefined)))
        );
        // The page needs a moment to open it, longer on a busy computer.
        const first = Effect.timeoutOrElse(Queue.take(mine.queue), { duration: '10 seconds', orElse: () => Effect.fail(noSound) });
        return Stream.concat(Stream.fromEffect(first), Stream.fromQueue(mine.queue));
    }).pipe(Stream.unwrap);

    return CallAudio.of({
        chunks,
        receive: pcm =>
            Effect.sync(() => {
                // Half a sample at the end would shift everything after it.
                if (reader) Queue.offerAllUnsafe(reader.queue, reader.cut(pcm.subarray(0, pcm.length - (pcm.length % 2))));
            }),
    });
};

export const layer = Layer.succeed(CallAudio, make());

/** The sound of the computer on Windows. */
export const systemAudio = Layer.effect(
    SystemAudio,
    Effect.map(CallAudio, ({ chunks }) => ({ chunks }))
);
