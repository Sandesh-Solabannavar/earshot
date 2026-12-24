import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { THEMES } from './view.ts';

const IDS = ['dark', 'light', 'midnight', 'sepia', 'catppuccin', 'gruvbox', 'rosepine', 'solarized', 'tokyonight'];
const VARIABLES = [
    'background foreground card card-foreground popover popover-foreground primary primary-foreground secondary secondary-foreground',
    'muted muted-foreground accent accent-foreground destructive border input ring',
    'side well soft mark mark-foreground record record-foreground ok warn pick',
]
    .join(' ')
    .split(' ');

/** Each pair: the colour of the text or line, what it stands on, and the least contrast. */
const PAIRS: [string, string, number][] = [
    ...['foreground', 'soft', 'muted-foreground', 'ok', 'warn', 'destructive', 'pick'].flatMap(text =>
        ['background', 'side', 'popover'].map((under): [string, string, number] => [text, under, 4.5])
    ),
    ...['foreground', 'soft'].flatMap(text => ['well', 'secondary'].map((under): [string, string, number] => [text, under, 4.5])),
    // Highlighted code stands on the well, and the delete button on the secondary colour.
    ...['ok', 'warn', 'muted-foreground', 'destructive'].map((text): [string, string, number] => [text, 'well', 4.5]),
    ['destructive', 'secondary', 4.5],
    // What the components use.
    ...['card', 'popover', 'primary', 'secondary', 'accent', 'muted', 'mark', 'record'].map((name): [string, string, number] => [
        `${name}-foreground`,
        name,
        4.5,
    ]),
    // The focus ring.
    ...['background', 'side', 'popover'].map((under): [string, string, number] => ['ring', under, 3]),
    // The words of a search.
    ['background', 'ring', 4.5],
    // A switch that is off.
    ['muted-foreground', 'input', 3],
    // Lines are decoration, but they must be there.
    ...['border', 'input'].map((line): [string, string, number] => [line, 'background', 1.2]),
];

const css = readFileSync(new URL('themes.css', import.meta.url), 'utf8');
const themes = new Map(
    [...css.matchAll(/\[data-theme='([a-z]+)'\]\s*\{([^}]*)\}/g)].map(([, id, body]) => [
        id!,
        new Map([...body!.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!])),
    ])
);

/** WCAG 2: the relative luminance of a `#rrggbb` colour. */
function luminance(hex: string) {
    expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    const [r, g, b] = [1, 3, 5].map(at => {
        const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string) {
    const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (high! + 0.05) / (low! + 0.05);
}

it('has the nine themes, the same ones the page offers', () => {
    expect([...themes.keys()]).toEqual(IDS);
    expect(Object.keys(THEMES)).toEqual(IDS);
});

it.each(IDS)('%s sets every variable', id => {
    expect([...themes.get(id)!.keys()].sort()).toEqual([...VARIABLES].sort());
});

it.each(IDS)('%s can be read', id => {
    const colour = (name: string) => themes.get(id)!.get(name)!;
    const tooFaint = PAIRS.map(([text, under, least]) => [text, under, least, contrast(colour(text), colour(under))] as const)
        .filter(([, , least, ratio]) => ratio < least)
        .map(([text, under, , ratio]) => `${text} on ${under}: ${ratio.toFixed(2)}`);
    expect(tooFaint).toEqual([]);
});
