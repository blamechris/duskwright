/**
 * @jest-environment jsdom
 */
import {BUILD_FAILED_MESSAGE, SAVE_FAILED_MESSAGE, commitPickedRule} from '../../../src/picker/index';
import * as storage from '../../../src/rules/storage';

jest.mock('../../../src/rules/storage');

const generated = {selector: '#site-header', strategy: 'id' as const, confidence: 0.95, expectedMatches: 1};
const flush = () => new Promise((r) => setTimeout(r, 0));

function noticeText(): string | null {
    const host = document.getElementById('duskwright-host');
    // The shadow root is closed, so the host's presence is what is observable here.
    return host ? 'shown' : null;
}

beforeEach(() => {
    document.getElementById('duskwright-host')?.remove();
    jest.clearAllMocks();
});

test('a saved rule shows no notice', async () => {
    (storage.saveRule as jest.Mock).mockResolvedValue(undefined);
    commitPickedRule(generated);
    await flush();
    expect(storage.saveRule).toHaveBeenCalledTimes(1);
    expect(noticeText()).toBeNull();
});

test('a storage failure shows a notice', async () => {
    (storage.saveRule as jest.Mock).mockRejectedValue(new Error('quota'));
    commitPickedRule(generated);
    await flush();
    expect(noticeText()).toBe('shown');
    expect(SAVE_FAILED_MESSAGE).toMatch(/could not save/);
});

test('a rule that cannot be built shows a notice and stores nothing', async () => {
    commitPickedRule({...generated, expectedMatches: 2});
    await flush();
    expect(storage.saveRule).not.toHaveBeenCalled();
    expect(noticeText()).toBe('shown');
    expect(BUILD_FAILED_MESSAGE).toMatch(/cannot save/);
});
