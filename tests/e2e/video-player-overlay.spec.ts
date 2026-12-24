import {test, expect} from '@playwright/test';
import type {BrowserContext, Page} from '@playwright/test';

import {launchContext} from '../purity/harness';
import {startFixtureServers} from '../fixtures/server.mjs';

// A watch-page player stacks transparent overlay layers over the video. Their background-color
// reads a variable the page never declares, which natively leaves them clear. The engine used to
// substitute a solid dark colour, painting an opaque box over the video.

let servers: Awaited<ReturnType<typeof startFixtureServers>>;
let context: BrowserContext;
let page: Page;

test.beforeAll(async () => {
    servers = await startFixtureServers();
});

test.afterAll(async () => {
    await servers?.close();
});

test.beforeEach(async () => {
    context = await launchContext(true);
    page = await context.newPage();
    await page.goto(`${servers.pagesOrigin}/video-player-overlay.html`, {waitUntil: 'load'});
    // Wait until theming has landed: the page's own white body turns dark.
    await expect.poll(() => bg('body'), {timeout: 40000}).not.toBe('rgb(255, 255, 255)');
    // Both sheets, including the later one, must be processed before the clear-layer checks mean anything.
    await expect.poll(() => bg('.controls')).not.toBe('rgb(244, 244, 244)');
    await expect.poll(() => bg('.late')).not.toBe('rgb(238, 238, 238)');
});

test.afterEach(async () => {
    await context?.close();
});

function bg(selector: string): Promise<string> {
    return page.locator(selector).evaluate((element) => getComputedStyle(element).backgroundColor);
}

/** The red `.video` layer sits under both clear overlays; sample a pixel inside each inset. */
async function pixelAt(selector: string, dx: number, dy: number): Promise<string> {
    const box = (await page.locator(selector).boundingBox())!;
    const shot = await page.screenshot({clip: {x: box.x + dx, y: box.y + dy, width: 1, height: 1}});
    const decoder = await context.newPage();
    try {
        return await decoder.evaluate(async (b64) => {
            const image = new Image();
            image.src = `data:image/png;base64,${b64}`;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(image, 0, 0);
            const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
            return `${r},${g},${b}`;
        }, shot.toString('base64'));
    } finally {
        await decoder.close();
    }
}

async function expectPlayerVisible(): Promise<void> {
    // Layers declared against an undeclared variable stay transparent...
    expect(await bg('.overlay-unset')).toBe('rgba(0, 0, 0, 0)');
    expect(await bg('.overlay-unset-inner')).toBe('rgba(0, 0, 0, 0)');
    // Declared, but on an element this layer is not inside: still undefined here.
    expect(await bg('.overlay-scoped')).toBe('rgba(0, 0, 0, 0)');
    // ...so the video shows through them, centre and just inside the edge. The theme's dark
    // background colour is rgb(24, 26, 27); the video is a red block.
    for (const [x, y] of [[0.5, 0.5], [0.12, 0.5], [0.3, 0.3]] as const) {
        const box = (await page.locator('#movie_player').boundingBox())!;
        const [r, g, b] = (await pixelAt('#movie_player', box.width * x, box.height * y)).split(',').map(Number);
        expect(r, `video pixel at ${x},${y}`).toBeGreaterThan(g + 60);
        expect(r).toBeGreaterThan(b + 60);
    }
}

test('overlays on an undeclared variable stay clear and the rest of the page is dark', async () => {
    await expectPlayerVisible();
    // The page itself is still themed.
    expect(await bg('body')).not.toBe('rgb(255, 255, 255)');
    expect(await bg('body')).not.toBe('rgba(0, 0, 0, 0)');
    // Declared variables keep being themed, including one declared by a later sheet.
    expect(await bg('.controls')).not.toBe('rgb(244, 244, 244)');
    expect(await bg('.controls')).not.toBe('rgba(0, 0, 0, 0)');
    expect(await bg('.late')).not.toBe('rgb(238, 238, 238)');
    expect(await bg('.late')).not.toBe('rgba(0, 0, 0, 0)');
    expect(await bg('.scrim')).not.toBe('rgba(255, 255, 255, 0.4)');
    expect(await bg('.scrim')).not.toBe('rgba(0, 0, 0, 0)');
});

test('overlays stay clear in a larger (theater-sized) player', async () => {
    await page.locator('#movie_player').evaluate((element) => element.classList.add('theater'));
    await expectPlayerVisible();
});

test('overlays stay clear when the player fills the viewport', async () => {
    // Headless Chromium will not enter real fullscreen, so this stands in with a fixed,
    // viewport-sized player. The overlay background does not depend on the mode; the check is
    // that no size-specific rule path reintroduces a solid layer.
    await page.setViewportSize({width: 1280, height: 720});
    await page.locator('#movie_player').evaluate((element) => element.classList.add('fullscreen'));
    await expectPlayerVisible();
});
