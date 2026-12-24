import { Keys } from '../Keys.tsx';

/** After the first press of the hotkey. */
export function EraseAgain({ keybind }: { keybind: string }) {
    return (
        <p role="alert">
            Press <Keys keybind={keybind} /> again to erase everything and quit.
        </p>
    );
}
