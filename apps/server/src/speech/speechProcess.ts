// Runs in a process of its own, so that a crash of the speech model does not end the server, and its memory is free after each call.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Session } from 'transcribe-cpp';
import { parentPort, type Port } from '../parentPort.ts';

/** With more, a video call beside it makes each answer slower. */
const THREADS = 2;
const LIMIT_MS = 10_000;
/** Seconds of silence. Each length makes the driver of a graphics card compile other programs, and together they are all that speech needs. */
const WARM_UP = [2, 4, 8, 18];

/** The path of the model first, then one sentence at a time. */
type Work = { readonly model: string } | { readonly pcm16k: Uint8Array; readonly language: string };
export interface SpeechRequest {
    readonly id: number;
    readonly work: Work;
}
export interface SpeechReply {
    readonly id: number;
    /** For the model, what it runs on: `cpu`, or a kind of graphics card. Null when it failed. Without the reason, which could hold what was said. */
    readonly text: string | null;
}

let session: Session | undefined;

async function run(work: Work) {
    if ('model' in work) {
        const folder = dirname(createRequire(import.meta.url).resolve(`@transcribe-cpp/${process.platform}-${process.arch}-cpu-vulkan/package.json`));
        const file = process.platform === 'win32' ? 'transcribe.dll' : 'libtranscribe.so';
        // The system can only load a real file.
        process.env.TRANSCRIBE_LIBRARY = join(folder, file).replace('app.asar', 'app.asar.unpacked');
        const { TranscribeModel } = await import('transcribe-cpp');
        // A graphics card when there is one that works with it, otherwise the processor.
        const model = await TranscribeModel.load(work.model, { backend: 'auto' });
        session = model.createSession({ nThreads: THREADS });
        const { deviceType } = model.device;
        // The first time on a computer this takes half a minute, later less than a second: the driver keeps what it compiled.
        if (deviceType !== 'cpu') {
            for (const seconds of WARM_UP) await session.run(new Float32Array(seconds * 16_000), { language: 'en' });
        }
        return deviceType;
    }
    if (!session) return null;
    const { buffer, byteOffset, byteLength } = work.pcm16k;
    const sound = Float32Array.from(new Int16Array(buffer, byteOffset, byteLength / 2), sample => sample / 32768);
    const { text } = await session.run(sound, { language: work.language, signal: AbortSignal.timeout(LIMIT_MS) });
    return text.trim();
}

function serve(port: Port) {
    let last = Promise.resolve();
    // The server is gone.
    port.on('close', () => process.exit());
    port.on('message', ({ data }) => {
        const { id, work } = data as SpeechRequest;
        last = last
            .then(() => run(work))
            .catch(() => null)
            .then(text => port.postMessage({ id, text } satisfies SpeechReply));
    });
    port.start();
}

parentPort?.on('message', ({ ports }) => ports.forEach(serve));
