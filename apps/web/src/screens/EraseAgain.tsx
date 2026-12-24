import { showKeys } from '../keybind.ts';

/** After the first press of the hotkey. */
export function EraseAgain({ keybind }: { keybind: string }) {
    return (
        <p role="alert">
            Press{' '}
            <kbd className="rounded-md border border-input px-1.5 py-0.5 font-sans text-[13px] whitespace-nowrap text-foreground">
                {showKeys(keybind)}
            </kbd>{' '}
            again to erase everything and quit.
        </p>
    );
}
