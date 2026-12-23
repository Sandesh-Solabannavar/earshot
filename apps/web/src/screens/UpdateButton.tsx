import type { UpdateAction, UpdateState } from '@earshot/desktop';
import { Button } from '@/components/ui/button.tsx';

function describeStep({ status, version, percent }: UpdateState): { text: string; action?: UpdateAction } {
    switch (status) {
        case 'available':
            return { text: `Download Earshot ${version}`, action: 'download' };
        case 'downloading':
            return { text: `Downloading ${percent}%` };
        case 'downloaded':
            return { text: `Restart to update to ${version}`, action: 'install' };
        case 'installing':
            return { text: 'Updating...' };
        case 'checking':
            return { text: 'Checking...' };
        default:
            return { text: 'Check for updates', action: 'check' };
    }
}

/** The next step on the way to the new version. */
export function UpdateButton({ update, className }: { update: UpdateState; className?: string }) {
    const { text, action } = describeStep(update);
    return (
        <Button
            variant={update.version ? 'default' : 'secondary'}
            size="sm"
            className={className}
            disabled={!action}
            onClick={() => action && window.desktop?.update(action)}
        >
            {text}
        </Button>
    );
}
