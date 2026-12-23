import { Minus, X } from 'lucide-react';
import { Button } from '@/components/ui/button.tsx';

/** The top of a screen: drags the window, and has its buttons. */
export function WindowStrip() {
    const { desktop } = window;
    return (
        <div className="flex h-12 shrink-0 items-center justify-end gap-1 px-3 window-drag">
            {desktop && (
                <>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground [-webkit-app-region:no-drag]"
                        aria-label="Minimise"
                        onClick={() => desktop.minimize()}
                    >
                        <Minus />
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground [-webkit-app-region:no-drag]"
                        aria-label="Close"
                        onClick={() => desktop.quit()}
                    >
                        <X />
                    </Button>
                </>
            )}
        </div>
    );
}
