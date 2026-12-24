import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button.tsx';
import { cn } from '@/utils/tailwind';

export function useCopy() {
    /** A new object for each try, so that its time begins again. */
    const [copied, setCopied] = useState<{ readonly worked: boolean } | null>(null);
    useEffect(() => {
        if (!copied?.worked) return;
        const timer = setTimeout(() => setCopied(null), 2000);
        return () => clearTimeout(timer);
    }, [copied]);

    async function copy(text: string) {
        try {
            await navigator.clipboard.writeText(text);
            setCopied({ worked: true });
        } catch {
            setCopied({ worked: false });
        }
    }
    return { copied, copy };
}

export function CopyButton({
    label,
    getText,
    disabled,
    className,
}: {
    label: string;
    getText: () => string;
    disabled?: boolean;
    className?: string;
}) {
    const { copied, copy } = useCopy();
    const hasFailed = copied?.worked === false;
    return (
        <Button
            type="button"
            variant="ghost"
            size={hasFailed ? 'sm' : 'icon-sm'}
            // Not selectable, or its words would be in an answer that is copied by hand.
            // Relative, or its hidden label makes the page around a long call higher than the window.
            className={cn('relative text-soft select-none', copied?.worked && 'text-ok hover:text-ok', hasFailed && 'text-destructive', className)}
            aria-live="polite"
            title={label}
            disabled={disabled}
            onClick={() => copy(getText())}
        >
            {hasFailed ? 'Not copied' : <span className="sr-only">{copied ? 'Copied' : label}</span>}
            {copied?.worked ? <Check /> : <Copy />}
        </Button>
    );
}

/** Code first, so that stars in it stay. */
const CODE_OR_BOLD = /(`{3,}|~{3,})[^]*?(?:\1|$)|(`+)[^]*?\2|\*\*(?=\S)(.+?)(?<=\S)\*\*/g;
export const withoutMarker = (text: string) => text.replace(CODE_OR_BOLD, (all, _fence, _tick, bold?: string) => bold ?? all);

export const CopyAnswer = ({ text, label = 'Copy the answer', className }: { text: string; label?: string; className?: string }) => (
    <CopyButton label={label} getText={() => withoutMarker(text)} disabled={!text} className={className} />
);
