import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import compression from 'compression';
import {
    resumableGenerationMiddleware,
    router as resumableGenerationsRouter,
    testExports,
} from '../src/resumable-generations.js';
import { observeRequestCancellation } from '../src/request-cancellation.js';
import { forwardFetchResponse } from '../src/util.js';
import { endsAtEventBoundary, startSseKeepAlive, SSE_KEEP_ALIVE_COMMENT } from '../src/sse-keep-alive.js';

let server;
let baseUrl;
let tempRoot;
/** @type {Array<{ stream: PassThrough, aborted: boolean, resolveFinish: () => void, finished: Promise<void> }>} */
const activeStreams = [];

function resetRegistry() {
    for (const generation of [...testExports.generations.values()]) {
        generation.forceDiscard();
    }
    testExports.generations.clear();
    testExports.hydratedProfiles.clear();
    testExports.setTotalBufferedBytes(0);
    activeStreams.length = 0;
}

function encodeContext(context) {
    return Buffer.from(JSON.stringify(context), 'utf8').toString('base64');
}

async function listen(app) {
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        srv.once('listening', resolve);
        srv.once('error', reject);
    });
    return srv;
}

beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-resumable-test-'));
    const app = express();
    app.use(compression({
        filter: (req, res) => {
            const contentType = String(res.getHeader('Content-Type') ?? '').toLowerCase();
            if (contentType.split(';', 1)[0].trim() === 'text/event-stream') {
                return false;
            }
            const cacheControl = String(res.getHeader('Cache-Control') ?? '').toLowerCase();
            if (cacheControl.split(',').map(part => part.trim()).includes('no-transform')) {
                return false;
            }
            return compression.filter(req, res);
        },
    }));
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: req.get('x-test-user') || 'default-user' },
            directories: { root: path.join(tempRoot, req.get('x-test-user') || 'default-user') },
        };
        next();
    });
    app.use('/api/resumable-generations', resumableGenerationsRouter);
    app.use(resumableGenerationMiddleware);

    // Simulates a streaming backend handler using observeRequestCancellation + forwardFetchResponse
    app.post('/api/test/stream', async (req, res) => {
        const stream = new PassThrough();
        let resolveFinish;
        const finished = new Promise(resolve => { resolveFinish = resolve; });
        const record = { stream, aborted: false, resolveFinish, finished };
        activeStreams.push(record);

        observeRequestCancellation(req, res, {
            onAbort: () => {
                record.aborted = true;
                stream.destroy();
                resolveFinish();
            },
        });

        const fakeUpstream = {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }),
            body: stream,
        };
        stream.once('end', resolveFinish);
        stream.once('close', resolveFinish);
        await forwardFetchResponse(fakeUpstream, res);
    });

    server = await listen(app);
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(() => {
    resetRegistry();
});

afterAll(async () => {
    resetRegistry();
    if (server) {
        await new Promise(resolve => server.close(resolve));
    }
    if (tempRoot) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

describe('Resumable generations server', () => {
    test('survives client socket disconnect, completes upstream, and replays from byte offset', async () => {
        const genId = 'gen_survive_disconnect_01';
        const ctx = { v: 2, chatId: 'chat-1', characterAvatar: 'char.png', type: 'normal', streaming: true };

        // Start streaming request and forcefully destroy the client socket after chunk 1
        const receivedChunk1 = await new Promise((resolve, reject) => {
            const req = http.request(`${baseUrl}/api/test/stream`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Generation-Id': genId,
                    'X-Generation-Context': encodeContext(ctx),
                },
            }, res => {
                let firstChunk = '';
                res.on('data', chunk => {
                    firstChunk += chunk.toString('utf8');
                    req.destroy();
                    resolve(firstChunk);
                });
            });
            req.on('error', err => {
                if (err.code !== 'ECONNRESET') reject(err);
            });
            req.end(JSON.stringify({ prompt: 'hi' }));

            // Wait until server registers the stream, then push chunk 1
            const waitStream = setInterval(() => {
                if (activeStreams.length > 0) {
                    clearInterval(waitStream);
                    activeStreams[0].stream.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
                }
            }, 10);
        });

        expect(receivedChunk1).toContain('Hello ');
        // Give disconnect events a tick to fire
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(activeStreams[0].aborted).toBe(false);

        // Push chunk 2 and finish upstream while NO client is connected
        activeStreams[0].stream.write('data: {"choices":[{"delta":{"content":"world!"}}]}\n\n');
        activeStreams[0].stream.write('data: [DONE]\n\n');
        activeStreams[0].stream.end();
        await activeStreams[0].finished;

        // Resume from the exact byte offset already received
        const offset = Buffer.byteLength(receivedChunk1, 'utf8');
        const resumeRes = await fetch(`${baseUrl}/api/resumable-generations/resume`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: genId, offset }),
        });
        expect(resumeRes.status).toBe(200);
        expect(resumeRes.headers.get('x-generation-status')).toBe('200');
        const tail = await resumeRes.text();
        expect(tail).toContain('world!');
        expect(tail).toContain('[DONE]');
        expect(tail).not.toContain('Hello ');
    });

    test('aborts non-resumable requests immediately on client disconnect', async () => {
        await new Promise((resolve, reject) => {
            const req = http.request(`${baseUrl}/api/test/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            }, res => {
                res.once('data', () => {
                    req.destroy();
                    resolve();
                });
            });
            req.on('error', err => {
                if (err.code !== 'ECONNRESET') reject(err);
            });
            req.end(JSON.stringify({ prompt: 'hi' }));

            const waitStream = setInterval(() => {
                if (activeStreams.length > 0) {
                    clearInterval(waitStream);
                    activeStreams[0].stream.write('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n');
                }
            }, 10);
        });

        await activeStreams[0].finished;
        expect(activeStreams[0].aborted).toBe(true);
    });

    test('explicit /cancel aborts upstream and hides job from /list', async () => {
        const genId = 'gen_explicit_cancel_02';
        const ctx = { v: 2, chatId: 'chat-2', characterAvatar: 'char.png', type: 'normal', streaming: true };

        const req = http.request(`${baseUrl}/api/test/stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Generation-Id': genId,
                'X-Generation-Context': encodeContext(ctx),
            },
        });
        req.on('error', () => undefined);
        req.end(JSON.stringify({ prompt: 'hi' }));

        await new Promise(resolve => {
            const timer = setInterval(() => {
                if (activeStreams.length > 0) {
                    clearInterval(timer);
                    resolve();
                }
            }, 10);
        });

        const cancelRes = await fetch(`${baseUrl}/api/resumable-generations/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: genId }),
        });
        expect(cancelRes.status).toBe(204);
        await activeStreams[0].finished;
        expect(activeStreams[0].aborted).toBe(true);

        const listRes = await fetch(`${baseUrl}/api/resumable-generations/list`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        const { jobs } = await listRes.json();
        expect(jobs.find(j => j.id === genId)).toBeUndefined();
        req.destroy();
    });

    test('persists finished context-tagged reply to disk, survives simulated restart, and cleans up on /discard', async () => {
        const genId = 'gen_disk_persist_03';
        const ctx = { v: 2, chatId: 'chat-3', characterAvatar: 'char.png', type: 'normal', streaming: true };

        const responsePromise = fetch(`${baseUrl}/api/test/stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Generation-Id': genId,
                'X-Generation-Context': encodeContext(ctx),
            },
            body: JSON.stringify({ prompt: 'persist me' }),
        });

        await new Promise(resolve => {
            const timer = setInterval(() => {
                if (activeStreams.length > 0) {
                    clearInterval(timer);
                    resolve();
                }
            }, 10);
        });

        activeStreams[0].stream.write('data: {"choices":[{"delta":{"content":"Saved across restart"}}]}\n\n');
        activeStreams[0].stream.write('data: [DONE]\n\n');
        activeStreams[0].stream.end();
        const res = await responsePromise;
        await res.text();

        // Simulate full server restart by clearing in-memory maps without discarding disk files
        testExports.generations.clear();
        testExports.hydratedProfiles.clear();
        testExports.setTotalBufferedBytes(0);

        const listRes = await fetch(`${baseUrl}/api/resumable-generations/list`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        expect(listRes.status).toBe(200);
        const { jobs } = await listRes.json();
        expect(jobs).toHaveLength(1);
        expect(jobs[0].id).toBe(genId);
        expect(jobs[0].status).toBe('finished');
        expect(jobs[0].context).toEqual(ctx);

        const replayRes = await fetch(`${baseUrl}/api/resumable-generations/resume`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: genId, offset: 0 }),
        });
        expect(replayRes.status).toBe(200);
        expect(await replayRes.text()).toContain('Saved across restart');

        // Discard should remove disk files too
        const discardRes = await fetch(`${baseUrl}/api/resumable-generations/discard`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: genId }),
        });
        expect(discardRes.status).toBe(204);

        const persistDir = path.join(tempRoot, 'default-user', testExports.PERSIST_DIR_NAME);
        expect(fs.existsSync(path.join(persistDir, `${genId}.json`))).toBe(false);
        expect(fs.existsSync(path.join(persistDir, `${genId}.bin`))).toBe(false);
    });
});

describe('SSE keep-alive', () => {
    test('detects event boundaries correctly', () => {
        expect(endsAtEventBoundary('')).toBe(true);
        expect(endsAtEventBoundary('data: hi\n\n')).toBe(true);
        expect(endsAtEventBoundary('data: hi\r\n\r\n')).toBe(true);
        expect(endsAtEventBoundary('data: hi\n')).toBe(false);
        expect(endsAtEventBoundary('data: hi')).toBe(false);
    });

    test('writes keep-alive comment only at event boundaries', () => {
        const written = [];
        let scheduled = null;
        const ka = startSseKeepAlive({
            write: comment => written.push(comment),
            intervalMs: 100,
            setTimer: (fn) => { scheduled = fn; return 1; },
            clearTimer: () => { scheduled = null; },
        });
        ka.touch('data: partial');
        scheduled();
        expect(written).toEqual([]);
        ka.touch('\n\n');
        scheduled();
        expect(written).toEqual([SSE_KEEP_ALIVE_COMMENT]);
        ka.stop();
    });
});
