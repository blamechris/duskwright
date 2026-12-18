import type {Theme} from '../definitions';
import {isFirefox} from '../utils/platform';

import {cssFilterStyleSheetTemplate} from './css-filter';
import {createFilterMatrix, Matrix} from './utils/matrix';
import type {SiteFixesIndex} from './utils/parse';

export function createSVGFilterStylesheet(config: Theme, url: string, isTopFrame: boolean, fixes: string, index: SiteFixesIndex): string {
    // The filter is embedded as a data: URL so no <svg> has to be inserted into the page.
    // Measured in Chromium: a page CSP without data: in img-src does not block it
    // (tests/purity/theme-modes.spec.ts, csp-strict.html). Other browsers are unmeasured.
    const filterValue = getEmbeddedSVGFilterValue(getSVGFilterMatrixValue(config));
    const reverseFilterValue = getEmbeddedSVGFilterValue(getSVGReverseFilterMatrixValue());
    const filterRoot = isFirefox ? 'body' : 'html';
    return cssFilterStyleSheetTemplate(filterRoot, filterValue, reverseFilterValue, config, url, isTopFrame, fixes, index);
}

function getEmbeddedSVGFilterValue(matrixValue: string): string {
    const id = 'dark-reader-filter';
    const svg = [
        '<svg xmlns="http://www.w3.org/2000/svg">',
        // x/y/width/height: the region the removed DOM filter used, for dynamic content
        // (https://bugs.chromium.org/p/chromium/issues/detail?id=647437).
        `<filter id="${id}" x="0" y="0" width="99999" height="99999" style="color-interpolation-filters: sRGB;">`,
        `<feColorMatrix type="matrix" values="${matrixValue}" />`,
        '</filter>',
        '</svg>',
    ].join('');
    return `url(data:image/svg+xml;base64,${btoa(svg)}#${id})`;
}

function toSVGMatrix(matrix: number[][]): string {
    return matrix.slice(0, 4).map((m) => m.map((m) => m.toFixed(3)).join(' ')).join(' ');
}

export function getSVGFilterMatrixValue(config: Theme): string {
    return toSVGMatrix(createFilterMatrix(config));
}

export function getSVGReverseFilterMatrixValue(): string {
    return toSVGMatrix(Matrix.invertNHue());
}
