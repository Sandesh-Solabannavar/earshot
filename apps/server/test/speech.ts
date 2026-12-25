import { createServer, type ServerResponse } from 'node:http';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Stream from 'effect/Stream';
import { Editors } from '../src/editors/Editors.ts';
import { Summary } from '../src/session/Summary.ts';
import { SoundTest } from '../src/speech/SoundTest.ts';
import { until } from './storage.ts';

/** Chunks of 0.1 s that all have this loudness. */
export const sound = (value: number, count: number) =>
    Array.from({ length: count }, () => {
        const chunk = Buffer.alloc(4800);
        for (let offset = 0; offset < 4800; offset += 2) chunk.writeInt16LE(value, offset);
        return new Uint8Array(chunk);
    });
/** So long that the speaker is done. */
export const silence = sound(0, 12);
/** A sentence and the pause after it. The loudness tells in a request which one it is. */
export const sentence = (loudness = 5000) => [...sound(loudness, 5), ...silence];

/** The transcription service. The test answers each request when it wants to. */
export const serve = Effect.gen(function* () {
    const requests: {
        readonly samples: Int16Array;
        readonly auth: string | undefined;
        readonly text: string;
        readonly reply: ServerResponse;
        isClosed: boolean;
    }[] = [];
    const server = createServer((req, reply) => {
        const parts: Buffer[] = [];
        req.on('data', part => parts.push(part));
        req.on('end', () => {
            const body = Buffer.concat(parts);
            const start = body.indexOf('WAVEfmt ') + 36;
            const pcm = Buffer.from(body.subarray(start, start + body.readUInt32LE(start - 4)));
            const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
            const request = { samples, auth: req.headers.authorization, text: body.toString('latin1'), reply, isClosed: false };
            reply.on('close', () => void (request.isClosed = true));
            requests.push(request);
        });
    });
    yield* Effect.acquireRelease(
        Effect.promise(() => new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))),
        () => Effect.sync(() => (server.closeAllConnections(), server.close()))
    );
    const address = server.address();
    return {
        url: `http://127.0.0.1:${typeof address === 'object' ? address?.port : ''}/`,
        requests,
        /** Answers the request of the sentence with this loudness. */
        reply: (loudness: number, text: string, status = 200) =>
            Effect.gen(function* () {
                const find = () => requests.find(({ samples, reply }) => !reply.writableEnded && samples.includes(loudness));
                yield* until(() => find() !== undefined);
                const { reply } = find()!;
                reply.writeHead(status, { 'Content-Type': 'application/json' });
                reply.end(JSON.stringify(status === 200 ? { text } : { error: { message: text } }));
                yield* until(() => reply.writableFinished);
            }),
    };
});

/** For the tests of an erase that have no sound test or no summary. */
export const noEditors = Layer.succeed(Editors, {
    state: Stream.empty,
    pair: Effect.succeed(''),
    remove: () => Effect.void,
    type: () => Effect.void,
    read: Effect.succeed(undefined),
    stop: Effect.void,
});
export const noSoundTest = Layer.succeed(SoundTest, { run: Stream.empty, micAudio: () => Effect.void, stop: Effect.void });
export const noSummary = Layer.succeed(Summary, { write: () => Effect.succeed(''), stop: Effect.void });
