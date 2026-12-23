const QUALITY = { high: 0.85, medium: 0.6, low: 0.4 };
// The last frame can show what was there before the key press. When no newer one comes in this time, nothing has changed.
const NEXT_FRAME_MS = 300;
const FIRST_FRAME_MS = 5000;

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
        async jpeg(quality: 'high' | 'medium' | 'low'): Promise<Uint8Array> {
            await new Promise<void>(resolve => {
                video.requestVideoFrameCallback(() => resolve());
                setTimeout(resolve, video.videoWidth ? NEXT_FRAME_MS : FIRST_FRAME_MS);
            });
            if (track.readyState === 'ended' || !video.videoWidth) throw new Error('The screen gives no picture');
            const { width, height } = fitWidth(video.videoWidth, video.videoHeight);
            const canvas = new OffscreenCanvas(width, height);
            canvas.getContext('2d')!.drawImage(video, 0, 0, width, height);
            const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY[quality] });
            return new Uint8Array(await blob.arrayBuffer());
        },
        stop: () => track.stop(),
        /** Resolves when sharing ends without `stop`. */
        ended: new Promise<void>(resolve => track.addEventListener('ended', () => resolve())),
    };
}
