import { AppError } from '@earshot/contracts';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schedule from 'effect/Schedule';
import * as Stream from 'effect/Stream';
import { soundEnvironment } from '../process/environment.ts';
import { readBytes } from '../process/lineProcess.ts';

const CHUNK_BYTES = 4800;
// PipeWire moves the recorder to a new default device by itself, and gives silence while nothing plays.
const ARGS = ['-d', '@DEFAULT_MONITOR@', '--format=s16le', '--rate=24000', '--channels=1', '--latency-msec=50'];

const notInstalled = new AppError({ message: 'Install parec (libpulse) to hear the call' });
export const noSound = new AppError({
    message: 'The sound of this computer cannot be recorded. Check that its sound works, then start a new session.',
});

export class SystemAudio extends Context.Service<
    SystemAudio,
    {
        /** What the computer plays, as 0.1 s chunks of 24 kHz mono PCM16. Reading it starts a recorder, and the end of that stops it. */
        readonly chunks: Stream.Stream<Uint8Array, AppError>;
    }
>()('earshot/speech/SystemAudio') {}

/** Turns pieces of any size into chunks of 0.1 s. Use one per source: it keeps what is left for the next piece. */
export function makeChunker(): (bytes: Uint8Array) => ReadonlyArray<Uint8Array> {
    let rest = Buffer.alloc(0);

    return bytes => {
        const all = Buffer.concat([rest, bytes]);
        const count = Math.floor(all.length / CHUNK_BYTES);
        rest = all.subarray(count * CHUNK_BYTES);
        return Array.from({ length: count }, (_, index) => all.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES));
    };
}

export const make = (command = 'parec') => {
    const record = Stream.suspend(() =>
        readBytes({ command, args: ARGS, cwd: '/', env: soundEnvironment(process.env) }).pipe(Stream.map(makeChunker()), Stream.flattenIterable)
    ).pipe(
        Stream.mapError(({ kind }) => (kind === 'notInstalled' ? notInstalled : noSound)),
        // It never ends by itself while the sound server works, and hangs when that one hangs.
        Stream.timeout('3 seconds'),
        Stream.concat(Stream.fail(noSound))
    );
    const chunks = Stream.suspend(() => {
        let wasHeard = false;
        return record.pipe(
            Stream.tap(() => Effect.sync(() => void (wasHeard = true))),
            // The count begins again with every chunk.
            Stream.retry(
                Schedule.spaced('1 second').pipe(
                    Schedule.upTo({ times: 3 }),
                    Schedule.while(() => Effect.sync(() => wasHeard))
                )
            )
        );
    });
    return SystemAudio.of({ chunks });
};

export const layer = Layer.succeed(SystemAudio, make());
