import type { SettingsPatch } from '@earshot/contracts';
import { type ReactNode, useId } from 'react';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select.tsx';
import { updateSettings } from '../../client.ts';

export const save = (patch: SettingsPatch) => void updateSettings(patch);

export function Page({ title, intro, action, children }: { title: string; intro?: string; action?: ReactNode; children: ReactNode }) {
    return (
        <>
            <div className="flex items-center justify-between gap-4">
                <h3 className="text-[23px] leading-tight font-bold tracking-tight">{title}</h3>
                {action}
            </div>
            {intro && <p className="mt-1 text-soft">{intro}</p>}
            {children}
        </>
    );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section className="mt-5.5">
            <h4 className="mb-0.5 text-base font-bold">{title}</h4>
            {children}
        </section>
    );
}

/** One line of a page. `controlId` is the id of what the label belongs to. */
export function Row({ label, hint, controlId, children }: { label: string; hint: ReactNode; controlId?: string; children: ReactNode }) {
    const Label = controlId ? 'label' : 'p';
    return (
        <div className="flex flex-wrap items-center justify-between gap-x-4.5 gap-y-2 border-t py-3 [h4+&]:border-t-0">
            <div className="min-w-0 flex-1 basis-40">
                <Label htmlFor={controlId} className="block font-semibold">
                    {label}
                </Label>
                <div className="text-sm leading-snug wrap-anywhere text-muted-foreground">{hint}</div>
            </div>
            <div className="flex max-w-full shrink-0 items-center gap-2">{children}</div>
        </div>
    );
}

const toOption = ([id, name]: readonly [string, string]) => (
    <NativeSelectOption key={id} value={id}>
        {name}
    </NativeSelectOption>
);

export function SelectRow({
    label,
    hint,
    value,
    options,
    groupBy,
    onChange,
}: {
    label: string;
    hint: ReactNode;
    value: string;
    options: Iterable<readonly [string, string]>;
    /** The heading in the list above an option. */
    groupBy?: ((id: string) => string) | undefined;
    onChange: (value: string) => void;
}) {
    const id = useId();
    return (
        <Row label={label} hint={hint} controlId={id}>
            <NativeSelect
                id={id}
                className="border-transparent bg-secondary font-semibold"
                value={value}
                onChange={({ target }) => onChange(target.value)}
            >
                {groupBy
                    ? Array.from(
                          Map.groupBy(options, ([id]) => groupBy(id)),
                          ([label, options]) => (
                              <optgroup key={label} label={label} className="bg-popover text-popover-foreground">
                                  {options.map(toOption)}
                              </optgroup>
                          )
                      )
                    : Array.from(options, toOption)}
            </NativeSelect>
        </Row>
    );
}
