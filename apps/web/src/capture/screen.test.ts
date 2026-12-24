// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fitWidth, type Part, startScreenCapture } from './screen.ts';

/** The parts of Chromium that happy-dom does not have. `frame` is what the shared screen shows in the video now. */
let frame = { width: 0, height: 0, picture: '' };
let onFrame: Array<() => void> = [];
let drawn: unknown[] = [];
const track = Object.assign(new EventTarget(), { readyState: 'live', stop: vi.fn() });
const getDisplayMedia = vi.fn(async (_options: DisplayMediaStreamOptions) => ({ getVideoTracks: () => [track], getTracks: () => [track] }));

function show(picture: string, width = 2560, height = 1440) {
    frame = { width, height, picture };
    for (const callback of onFrame.splice(0)) callback();
}

beforeEach(() => {
    vi.useFakeTimers();
    frame = { width: 0, height: 0, picture: '' };
    onFrame = [];
    drawn = [];
    track.readyState = 'live';
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia } });
    vi.stubGlobal(
        'OffscreenCanvas',
        class {
            getContext = () => ({ drawImage: (...[, ...place]: unknown[]) => drawn.push([frame.picture, ...place]) });
            convertToBlob = async (options: unknown) => new Blob([JSON.stringify([frame.picture, options])]);
        }
    );
    const video = HTMLVideoElement.prototype;
    vi.spyOn(video, 'play').mockResolvedValue();
    Object.defineProperties(video, {
        srcObject: { configurable: true, writable: true, value: null },
        videoWidth: { configurable: true, get: () => frame.width },
        videoHeight: { configurable: true, get: () => frame.height },
        requestVideoFrameCallback: { configurable: true, value: (callback: () => void) => onFrame.push(callback) },
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

const decode = (jpeg: Uint8Array) => JSON.parse(new TextDecoder().decode(jpeg));

it('limits width to 1280 and keeps the ratio', () => {
    expect(fitWidth(2560, 1440)).toEqual({ width: 1280, height: 720 });
    expect(fitWidth(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWidth(1366, 768)).toEqual({ width: 1280, height: 720 });
    expect(fitWidth(1000, 500, 100)).toEqual({ width: 100, height: 50 });
});

it('asks once for five frames a second without sound', async () => {
    const capture = await startScreenCapture();
    show('one');
    const jpeg = capture.jpeg('low');
    show('two');
    await jpeg;
    expect(getDisplayMedia.mock.calls).toEqual([[{ video: { frameRate: 5 }, audio: false }]]);
});

it.each([
    ['high', 0.85],
    ['medium', 0.6],
    ['low', 0.4],
] as const)('makes a JPEG in %s quality that is at most 1280 wide', async (quality, value) => {
    const capture = await startScreenCapture();
    show('old');
    const jpeg = capture.jpeg(quality);
    show('screen');
    expect(decode(await jpeg)).toEqual(['screen', { type: 'image/jpeg', quality: value }]);
    expect(drawn).toEqual([['screen', 0, 0, 2560, 1440, 0, 0, 1280, 720]]);
});

it('cuts out the part before it makes the picture smaller', async () => {
    const capture = await startScreenCapture();
    const take = async (part: Part) => {
        const jpeg = capture.jpeg('high', part);
        show('wide', 3440, 1440);
        await jpeg;
        return drawn.pop();
    };
    show('wide', 3440, 1440);
    expect(await take({ x: 0.25, y: 0, width: 0.5, height: 1 })).toEqual(['wide', 860, 0, 1720, 1440, 0, 0, 1280, 1072]);
    // Smaller than the limit: as sharp as on the screen.
    expect(await take({ x: 0.75, y: 0.5, width: 0.25, height: 0.5 })).toEqual(['wide', 2580, 720, 860, 720, 0, 0, 860, 720]);
    // Rounding never goes past the edge: 1720.5 and 1719.5 pixels would both go up.
    const half = 1720.5 / 3440;
    expect(await take({ x: half, y: 0, width: 1 - half, height: 1 })).toEqual(['wide', 1721, 0, 1719, 1440, 0, 0, 1280, 1072]);
});

it('waits for the next frame, because the last one can be from before the key press', async () => {
    const capture = await startScreenCapture();
    show('old');
    const done = vi.fn();
    const jpeg = capture.jpeg('high').finally(done);
    await vi.advanceTimersByTimeAsync(250);
    expect(done).not.toHaveBeenCalled();
    show('new');
    expect(decode(await jpeg)[0]).toBe('new');
});

it('takes the last frame when no new one comes, because then nothing has changed', async () => {
    const capture = await startScreenCapture();
    show('still');
    const done = vi.fn();
    const jpeg = capture.jpeg('high').finally(done);
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toHaveBeenCalledOnce();
    expect(decode(await jpeg)[0]).toBe('still');
});

it('waits longer for the very first frame, but not forever', async () => {
    const capture = await startScreenCapture();
    const late = capture.jpeg('high');
    await vi.advanceTimersByTimeAsync(3000);
    show('first');
    expect(decode(await late)[0]).toBe('first');

    frame = { width: 0, height: 0, picture: '' };
    const never = expect(capture.jpeg('high')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    await never;
});

it('gives no old picture of a screen that is not shared any more', async () => {
    const capture = await startScreenCapture();
    show('old');
    const jpeg = expect(capture.jpeg('high')).rejects.toThrow();
    track.readyState = 'ended';
    track.dispatchEvent(new Event('ended'));
    await expect(capture.ended).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(300);
    await jpeg;
    expect(drawn).toEqual([]);
});

it('stops the stream', async () => {
    const capture = await startScreenCapture();
    capture.stop();
    expect(track.stop).toHaveBeenCalledOnce();
});
