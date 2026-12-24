const QUALITY = { high: 0.85, medium: 0.6, low: 0.4 };
// The last frame can show what was there before the key press. When no newer one comes in this time, nothing has changed.
const NEXT_FRAME_MS = 300;
const FIRST_FRAME_MS = 5000;

/** Of the shared screen, each from 0 to 1. So it does not matter how large a picture of the screen is. */
export interface Part {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}
const WHOLE: Part = { x: 0, y: 0, width: 1, height: 1 };

export function fitWidth(width: number, height: number, max = 1280) {
    const scale = Math.min(1, max / width);
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

/** Opens the screen picker. Rejects when nothing was chosen. */
export async function startScreenCapture() {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    const track = stream.getVideoTracks()[0]!;
    // Never in the page. It gets every frame all the same, also while the window is hidden.
    const video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    video.play().catch(() => {});

    return {
        /** Rejects when there is no picture. */
        async jpeg(quality: 'high' | 'medium' | 'low', part = WHOLE): Promise<Uint8Array<ArrayBuffer>> {
            await new Promise<void>(resolve => {
                video.requestVideoFrameCallback(() => resolve());
                setTimeout(resolve, video.videoWidth ? NEXT_FRAME_MS : FIRST_FRAME_MS);
            });
            if (track.readyState === 'ended' || !video.videoWidth) throw new Error('The screen gives no picture');
            // The edges are rounded and not the size, which could go past the end of the screen.
            const left = Math.round(part.x * video.videoWidth);
            const top = Math.round(part.y * video.videoHeight);
            const partWidth = Math.round((part.x + part.width) * video.videoWidth) - left;
            const partHeight = Math.round((part.y + part.height) * video.videoHeight) - top;
            const { width, height } = fitWidth(partWidth, partHeight);
            const canvas = new OffscreenCanvas(width, height);
            canvas.getContext('2d')!.drawImage(video, left, top, partWidth, partHeight, 0, 0, width, height);
            const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY[quality] });
            return new Uint8Array(await blob.arrayBuffer());
        },
        stop: () => track.stop(),
        /** Resolves when sharing ends without `stop`. */
        ended: new Promise<void>(resolve => track.addEventListener('ended', () => resolve())),
    };
}
