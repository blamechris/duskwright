// Inert since ADR 0008: nothing is inserted into the page any more, so no host breaks on style
// position. Kept, unused, until a follow-up deletes it (ADR 0007 D4).
const hostsBreakingOnStylePosition = [
    'chat.google.com',
    'gogoprivate.com',
    'gprivate.com',
    'www.berlingske.dk',
    'www.bloomberg.com',
    'www.diffusioneshop.com',
    'www.weekendavisen.dk',
    'zhale.me',
];

const mode = hostsBreakingOnStylePosition.includes(location.hostname) ? 'away' : 'next';

export function getStyleInjectionMode() {
    return mode;
}
