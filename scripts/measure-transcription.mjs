// Measures local transcription speed. Not part of the app.
// Usage: node scripts/measure-transcription.mjs <16 kHz mono 16-bit wav>
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const MODEL = 'parakeet-tdt-0.6b-v2-Q8_0.gguf';
const URL_BASE = 'https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v2-gguf/resolve/07cee0616125a08ef619729bb47f40ef747e4bc4/';
const SIZE = 729574912;
const SHA256 = 'f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa';
const SECONDS = 5;
const RUNS = 5;

function readPcm(path) {
    const wav = readFileSync(path);
    assert(wav.toString('latin1', 0, 4) === 'RIFF' && wav.toString('latin1', 8, 12) === 'WAVE', 'not a wav file');
    let format;
    for (let at = 12; at + 8 <= wav.length;) {
        const id = wav.toString('latin1', at, at + 4);
        const size = wav.readUInt32LE(at + 4);
        const body = wav.subarray(at + 8, at + 8 + size);
        if (id === 'fmt ') format = [body.readUInt16LE(0), body.readUInt16LE(2), body.readUInt32LE(4), body.readUInt16LE(14)].join();
        if (id === 'data') {
            assert(format === '1,1,16000,16', 'need 16 kHz mono 16-bit PCM');
            assert(body.length >= SECONDS * 16000 * 2, `need at least ${SECONDS} s of audio`);
            return Float32Array.from({ length: SECONDS * 16000 }, (_, i) => body.readInt16LE(i * 2) / 32768);
        }
        at += 8 + size + (size % 2);
    }
    throw new Error('wav file has no data');
}

assert(process.argv[2], 'usage: node scripts/measure-transcription.mjs <16 kHz mono wav>');
const pcm = readPcm(process.argv[2]);

// ~/.cache, not /tmp: /tmp is often memory-backed, and the model would take the memory being measured.
const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, 'measure-transcription-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));
setTimeout(() => {
    console.error('Timed out after 20 minutes.');
    process.exit(1);
}, 20 * 60_000).unref();

console.log('Installing transcribe-cpp@0.6.0');
// --ignore-scripts: the native libraries come prebuilt in optional packages.
execFileSync('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', 'transcribe-cpp@0.6.0'], {
    stdio: 'inherit',
    timeout: 5 * 60_000,
});

console.log(`Downloading ${MODEL}`);
const response = await fetch(URL_BASE + MODEL, { signal: AbortSignal.timeout(15 * 60_000) });
assert(response.ok, `download failed: HTTP ${response.status}`);
const file = join(dir, MODEL);
const hash = createHash('sha256');
await pipeline(
    response.body,
    async function* (chunks) {
        for await (const chunk of chunks) {
            hash.update(chunk);
            yield chunk;
        }
    },
    createWriteStream(file)
);
assert.strictEqual(statSync(file).size, SIZE, 'model size does not match');
assert.strictEqual(hash.digest('hex'), SHA256, 'model SHA-256 does not match');
console.log('Size and SHA-256 match');

const { TranscribeModel } = await import(pathToFileURL(join(dir, 'node_modules/transcribe-cpp/dist/index.js')));
let started = performance.now();
const model = await TranscribeModel.load(file, { backend: 'cpu' });
console.log(`Load time: ${((performance.now() - started) / 1000).toFixed(2)} s`);

for (const nThreads of [2, 4]) {
    const session = model.createSession({ nThreads });
    await session.run(pcm); // warm-up
    const times = [];
    let text;
    for (let i = 0; i < RUNS; i++) {
        started = performance.now();
        ({ text } = await session.run(pcm));
        times.push((performance.now() - started) / 1000);
    }
    session.dispose();
    console.log(`\n${nThreads} threads, ${SECONDS} s of audio`);
    console.log(`Text: ${text}`);
    console.log(`Times: ${times.map(t => t.toFixed(2)).join(', ')} s`);
    times.sort((a, b) => a - b);
    console.log(`Median: ${times[Math.floor(RUNS / 2)].toFixed(2)} s, slowest: ${times[RUNS - 1].toFixed(2)} s`);
}
model.dispose();
