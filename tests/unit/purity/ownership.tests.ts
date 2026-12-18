import {isViolation} from '../../purity/ownership';
import type {MutationDesc, NodeDesc} from '../../purity/ownership';

const node = (tag: string, over: Partial<NodeDesc> = {}): NodeDesc => ({
    nodeType: 1, tag, id: null, classes: [], ours: false, path: tag, ...over,
});
const ourStyle = node('style', {ours: true, classes: ['darkreader']});
const ourHost = node('div', {ours: true, id: 'duskwright-host'});
const childList = (target: NodeDesc, added: NodeDesc[], removed: NodeDesc[]): MutationDesc => ({
    type: 'childList', target, attributeName: null, oldValue: null, added, removed,
});

describe('isViolation (childList ownership)', () => {
    test('our <style> added under <head> is a violation', () => {
        expect(isViolation(childList(node('head'), [ourStyle], []))).toBe(true);
    });

    test('our <style> removed from <head> is a violation', () => {
        expect(isViolation(childList(node('head'), [], [ourStyle]))).toBe(true);
    });

    test('the overlay host added to or removed from <html> is allowed', () => {
        expect(isViolation(childList(node('html'), [ourHost], []))).toBe(false);
        expect(isViolation(childList(node('html'), [], [ourHost]))).toBe(false);
    });

    test('the overlay host under <body> or <head> is a violation', () => {
        expect(isViolation(childList(node('body'), [ourHost], []))).toBe(true);
        expect(isViolation(childList(node('head'), [], [ourHost]))).toBe(true);
    });

    test('a mixed add of the host and our <style> under <html> is a violation', () => {
        expect(isViolation(childList(node('html'), [ourHost, ourStyle], []))).toBe(true);
        expect(isViolation(childList(node('html'), [ourHost], [ourStyle]))).toBe(true);
    });

    test('a page node named like the host is not exempt', () => {
        const pageNode = node('div', {id: 'duskwright-host', ours: false});
        expect(isViolation(childList(node('html'), [pageNode], []))).toBe(true);
    });

    test('anything done to a node we own is not a violation', () => {
        expect(isViolation(childList(ourHost, [node('div')], []))).toBe(false);
    });

    test('attribute and characterData writes on page nodes are violations', () => {
        const attr: MutationDesc = {type: 'attributes', target: node('td'), attributeName: 'data-x', oldValue: null, added: [], removed: []};
        expect(isViolation(attr)).toBe(true);
        expect(isViolation({...attr, type: 'characterData'})).toBe(true);
    });
});
