import { Fragment } from 'react';
import { cn } from '@/utils/tailwind';
import { showKeys } from './keybind.ts';

/** Each key on its own: "Ctrl + ↵". Their colour comes from the text around them, so they can stand on anything. */
export const Keys = ({ keybind, className }: { keybind: string; className?: string }) => (
    <span className={cn('inline-flex items-center gap-1 align-middle text-xs leading-none font-medium whitespace-nowrap', className)}>
        {showKeys(keybind)
            .split(' + ')
            .map((key, index) => (
                <Fragment key={index}>
                    {index > 0 && ' + '}
                    <kbd className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm bg-current/10 px-1 font-sans">{key}</kbd>
                </Fragment>
            ))}
    </span>
);
