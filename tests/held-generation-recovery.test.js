import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
    captureRecoveryAnchor,
    getHeldReplyTarget,
    matchesHeldGenerationChat,
} from '../public/scripts/held-generation-recovery.js';
import { fetchResumable, setGenerationContext } from '../public/scripts/resumable-generation.js';

describe('Held generation recovery targeting', () => {
    test('matches solo and group chats accurately', () => {
        const soloCtx = { v: 2, chatId: 'chat-1', characterAvatar: 'alice.png', groupId: null };
        expect(matchesHeldGenerationChat(soloCtx, { chatId: 'chat-1', characterAvatar: 'alice.png', groupId: null })).toBe(true);
        expect(matchesHeldGenerationChat(soloCtx, { chatId: 'chat-2', characterAvatar: 'alice.png', groupId: null })).toBe(false);
        expect(matchesHeldGenerationChat(soloCtx, { chatId: 'chat-1', characterAvatar: 'alice.png', groupId: 'grp-1' })).toBe(false);

        const groupCtx = { v: 2, chatId: 'grp-chat', characterAvatar: 'alice.png', groupId: 'grp-1' };
        expect(matchesHeldGenerationChat(groupCtx, { chatId: 'grp-chat', characterAvatar: 'bob.png', groupId: 'grp-1' })).toBe(true);
        expect(matchesHeldGenerationChat(groupCtx, { chatId: 'grp-chat', characterAvatar: 'alice.png', groupId: 'grp-2' })).toBe(false);
        expect(matchesHeldGenerationChat(groupCtx, { chatId: 'grp-chat', characterAvatar: 'alice.png', groupId: null })).toBe(false);
    });

    test('targets normal append and refuses if chat advanced or anchor was edited', () => {
        const userMsg = { is_user: true, send_date: '2026-01-01', mes: 'Hello!' };
        const ctx = {
            v: 2,
            type: 'normal',
            chatLength: 1,
            lastSendDate: userMsg.send_date,
            lastIsUser: true,
            anchor: captureRecoveryAnchor(userMsg),
            startedAt: 1700000000000,
        };

        expect(getHeldReplyTarget([userMsg], ctx, 'run-1')).toEqual({ type: 'normal' });
        // Already saved with matching generation id -> idempotent 'saved'
        expect(getHeldReplyTarget([userMsg, { is_user: false, mes: 'Hi', extra: { resumable_generation_id: 'run-1' } }], ctx, 'run-1')).toEqual({ type: 'saved' });
        // Edited anchor -> refuse
        expect(getHeldReplyTarget([{ ...userMsg, mes: 'Edited!' }], ctx, 'run-1')).toBeNull();
        // Unrelated newer reply already appended -> refuse
        expect(getHeldReplyTarget([userMsg, { is_user: false, mes: 'Other reply', gen_started: new Date(1700000099999) }], ctx, 'run-1')).toBeNull();
    });

    test('targets regenerate when tail message matches pre-regenerate snapshot', () => {
        const userMsg = { is_user: true, send_date: '2026-01-01', mes: 'Tell me a joke' };
        const oldReply = { is_user: false, send_date: '2026-01-02', mes: 'Old joke', swipe_id: 0 };
        const ctx = {
            v: 2,
            type: 'regenerate',
            replaceTail: true,
            chatLength: 2,
            lastSendDate: oldReply.send_date,
            lastIsUser: false,
            anchor: captureRecoveryAnchor(oldReply),
            startedAt: 1700000000000,
        };

        expect(getHeldReplyTarget([userMsg, oldReply], ctx, 'run-2')).toEqual({ type: 'regenerate' });
        expect(getHeldReplyTarget([userMsg, { ...oldReply, mes: 'Changed' }], ctx, 'run-2')).toBeNull();
    });

    test('targets swipe and continue with prefix integrity', () => {
        const reply = { is_user: false, send_date: '2026-01-02', mes: 'Once upon a time', swipe_id: 0, extra: { reasoning: 'think' } };
        const swipeCtx = {
            v: 2,
            type: 'swipe',
            chatLength: 1,
            lastSendDate: reply.send_date,
            lastIsUser: false,
            anchor: captureRecoveryAnchor(reply),
            startedAt: 1700000000000,
        };
        expect(getHeldReplyTarget([reply], swipeCtx, 'run-3')).toEqual({ type: 'swipe', reasoningPrefix: '' });

        const contCtx = { ...swipeCtx, type: 'continue' };
        expect(getHeldReplyTarget([reply], contCtx, 'run-4')).toEqual({
            type: 'appendFinal',
            prefix: 'Once upon a time',
            reasoningPrefix: 'think',
        });
        // Even if partial continuation was saved mid-stream (same gen_started), original prefix still matches
        expect(getHeldReplyTarget([{ ...reply, mes: 'Once upon a time, there was', gen_started: new Date(contCtx.startedAt) }], contCtx, 'run-4')).toEqual({
            type: 'appendFinal',
            prefix: 'Once upon a time',
            reasoningPrefix: 'think',
        });
        // An unrelated edit (different gen_started) refuses to overwrite
        expect(getHeldReplyTarget([{ ...reply, mes: 'Once upon a time, edited manually' }], contCtx, 'run-4')).toBeNull();
        // If user edited the prefix, refuse even with matching gen_started
        expect(getHeldReplyTarget([{ ...reply, mes: 'Completely different', gen_started: new Date(contCtx.startedAt) }], contCtx, 'run-4')).toBeNull();
    });
});

describe('Resumable client fetchResumable', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
        global.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test('seamlessly stitches stream across mid-flight connection drop using byte offset', async () => {
        const encoder = new TextEncoder();
        const calls = [];
        global.fetch = jest.fn(async (url, init) => {
            calls.push({ url, init });
            if (url === '/api/backends/chat-completions/generate') {
                let sentFirst = false;
                const body = new ReadableStream({
                    pull(controller) {
                        if (!sentFirst) {
                            sentFirst = true;
                            controller.enqueue(encoder.encode('chunk-1-'));
                        } else {
                            controller.error(new TypeError('network error'));
                        }
                    },
                });
                return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
            }
            if (url === '/api/resumable-generations/resume') {
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(encoder.encode('chunk-2'));
                        controller.close();
                    },
                });
                return new Response(body, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream', 'X-Generation-Status': '200' },
                });
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const ac = new AbortController();
        setGenerationContext(ac.signal, { v: 2, chatId: 'c1', type: 'normal' });
        const response = await fetchResumable('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'X-CSRF-Token': 'tok' },
            body: '{}',
            signal: ac.signal,
        });

        expect(await response.text()).toBe('chunk-1-chunk-2');
        expect(calls.map(c => c.url)).toEqual([
            '/api/backends/chat-completions/generate',
            '/api/resumable-generations/resume',
        ]);
        expect(calls[0].init.headers['X-Generation-Id']).toMatch(/^[0-9a-f]{32}$/);
        expect(calls[0].init.headers['X-Generation-Context']).toBeTruthy();
        expect(calls[1].init.headers['X-Generation-Id']).toBeUndefined();
        expect(JSON.parse(calls[1].init.body).offset).toBe(8);
    });

    test('sends /cancel when caller explicitly aborts signal', async () => {
        const urls = [];
        global.fetch = jest.fn(async (url, init) => {
            urls.push(url);
            if (url === '/api/backends/chat-completions/generate') {
                return await new Promise((_resolve, reject) => {
                    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
                });
            }
            if (url === '/api/resumable-generations/cancel') {
                return new Response(null, { status: 204 });
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const ac = new AbortController();
        const reqPromise = fetchResumable('/api/backends/chat-completions/generate', {
            method: 'POST',
            headers: { 'X-CSRF-Token': 'tok' },
            body: '{}',
            signal: ac.signal,
        });
        await new Promise(resolve => setTimeout(resolve, 10));
        ac.abort(new Error('user stop'));
        await expect(reqPromise).rejects.toThrow('user stop');
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(urls).toContain('/api/resumable-generations/cancel');
    });
});
