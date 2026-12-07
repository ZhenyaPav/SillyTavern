/**
 * Resumable client-side fetch wrapper for generation requests.
 *
 * Tags each generation request with `X-Generation-Id` (and optional `X-Generation-Context`).
 * The server mirrors the response (`src/resumable-generations.js`) and does not abort upstream
 * when the browser socket drops. If the connection breaks or a mobile browser (e.g. Firefox
 * on Android) silently suspends the tab, this wrapper reattaches from the last received byte
 * offset so callers see one uninterrupted `Response` stream.
 *
 * Explicit aborts via the caller's `AbortSignal` (e.g. Stop button) send `POST /cancel` to
 * stop upstream generation for real. Closing or reloading the tab deliberately does NOT send
 * `/cancel`, allowing `recoverHeldGenerations()` to restore and save the reply on next visit.
 */

export const GENERATION_CONNECTION_LOST = 'GENERATION_CONNECTION_LOST';

const GENERATION_ID_HEADER = 'X-Generation-Id';
const GENERATION_CONTEXT_HEADER = 'X-Generation-Context';
const RESUME_URL = '/api/resumable-generations/resume';
const CANCEL_URL = '/api/resumable-generations/cancel';
const LIST_URL = '/api/resumable-generations/list';
const DISCARD_URL = '/api/resumable-generations/discard';
const STATUS_URL = '/api/resumable-generations/status';
const RESUME_RETRY_DELAYS_MS = Object.freeze([0, 1000, 2000, 5000]);
/** Foreground failure budget (~90s) before falling back to held-reply recovery. */
const MAX_RESUME_ATTEMPTS = 20;
/** Total attempt cap (covers long mobile background suspensions without burning foreground budget). */
const MAX_BACKGROUND_RESUME_ATTEMPTS = 720;
/** While the tab is hidden (e.g. Firefox Android background suspension), wait up to this long between probes. */
const HIDDEN_WAIT_MS = 30_000;
/** A stream with no bytes for this long when the page becomes visible again gets reconnected. */
const STALE_STREAM_MS = 5000;
/** On a visible page, a connection with no bytes for this long is checked with the server. */
const QUIET_STREAM_MS = 15_000;
const WATCHDOG_INTERVAL_MS = 5000;
const STATUS_TIMEOUT_MS = 10_000;
const GENERATION_RECONNECT = 'GENERATION_RECONNECT';
const SKIPPED_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding']);
const CANCEL_RETRY_DELAYS_MS = Object.freeze([0, 1000, 3000, 10_000, 30_000]);
const SHOWN_FAILURE_LIMIT = 50;

/** @type {Map<string, ResumableRequest>} */
const activeRequests = new Map();
/** Replies still being parsed or saved by this page, including after the last byte. */
const ownedReplies = new Map();
/** Replies this page stopped whose cancel has not reached the server yet. */
const stoppedReplies = new Set();
/** Replies whose failure this page already showed while they ran, newest last. */
const shownFailures = new Set();
/** @type {Set<(busy: boolean) => void>} */
const activityListeners = new Set();
let generationBusy = false;
/** @type {ReturnType<typeof setInterval>|null} */
let watchdogTimer = null;
/**
 * Chat/message-slot descriptions keyed by the abort signal the generation will be sent with.
 * @type {WeakMap<AbortSignal, Record<string, unknown>>}
 */
const pendingContexts = new WeakMap();

/**
 * @returns {boolean}
 */
function isPageHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/**
 * Tells the next request sent with `signal` which chat and message slot its reply belongs to,
 * so a closed or killed tab can recover and save it later.
 * @param {AbortSignal|null|undefined} signal Signal the request will be sent with
 * @param {Record<string, unknown>|null} context Small JSON-serialisable object, or null to clear
 */
export function setGenerationContext(signal, context) {
    if (!signal) {
        return;
    }
    if (context) {
        pendingContexts.set(signal, context);
    } else {
        pendingContexts.delete(signal);
    }
}

/**
 * @param {Record<string, unknown>} context Context object
 * @returns {string} base64 of the UTF-8 JSON
 */
function encodeContext(context) {
    const bytes = new TextEncoder().encode(JSON.stringify(context));
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

function notifyGenerationActivity() {
    const busy = activeRequests.size + ownedReplies.size > 0;
    if (busy === generationBusy) {
        return;
    }
    generationBusy = busy;
    for (const listener of activityListeners) {
        try {
            listener(busy);
        } catch (error) {
            console.warn('A generation activity listener failed:', error);
        }
    }
}

/**
 * @param {(busy: boolean) => void} listener
 * @returns {() => void} Unsubscribe
 */
export function onGenerationActivity(listener) {
    activityListeners.add(listener);
    listener(generationBusy);
    return () => activityListeners.delete(listener);
}

function createGenerationId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {AbortSignal|null} signal Aborted signal
 * @returns {any}
 */
function abortError(signal) {
    return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function reconnectReason() {
    return Object.assign(new Error('The connection was dropped to reattach to the reply.'), {
        name: 'GenerationReconnect',
        code: GENERATION_RECONNECT,
    });
}

function isDroppedConnection(error) {
    return error?.code === GENERATION_RECONNECT || error?.name === 'AbortError' || error?.name === 'TimeoutError';
}

function connectionLostError(message, cause) {
    return Object.assign(new Error(message, { cause }), { code: GENERATION_CONNECTION_LOST });
}

/**
 * @param {number} ms Delay
 * @param {AbortSignal|null} signal Cuts the wait short
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        signal?.addEventListener('abort', finish, { once: true });
    });
}

/**
 * Pauses while the tab is hidden (e.g. Firefox Android background suspension) and wakes
 * immediately when the tab becomes visible, `pageshow`/`online` fires, or `signal` aborts.
 * @param {AbortSignal|null} signal
 * @returns {Promise<void>}
 */
function waitWhileHidden(signal) {
    if (!isPageHidden() || signal?.aborted) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        let settled = false;
        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', onVisibility);
            }
            if (typeof window !== 'undefined') {
                window.removeEventListener('pageshow', finish);
                window.removeEventListener('online', finish);
            }
            resolve();
        };
        const onVisibility = () => {
            if (!isPageHidden()) {
                finish();
            }
        };
        const timer = setTimeout(finish, HIDDEN_WAIT_MS);
        signal?.addEventListener('abort', finish, { once: true });
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', onVisibility);
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('pageshow', finish, { once: true });
            window.addEventListener('online', finish, { once: true });
        }
    });
}

/**
 * @param {HeadersInit|undefined|null} headers
 * @returns {Record<string, string>}
 */
function headersToObject(headers) {
    if (!headers) {
        return {};
    }
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        return Object.fromEntries(headers.entries());
    }
    if (Array.isArray(headers)) {
        return Object.fromEntries(headers);
    }
    return { ...headers };
}

/**
 * @param {Headers} headers
 * @returns {Record<string, string>}
 */
function copyResponseHeaders(headers) {
    /** @type {Record<string, string>} */
    const copy = {};
    headers?.forEach?.((value, name) => {
        if (!SKIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
            copy[name] = value;
        }
    });
    return copy;
}

class ResumableRequest {
    /**
     * @param {string} url Generation endpoint
     * @param {RequestInit} init Fetch options as the caller passed them
     */
    constructor(url, init) {
        this.id = createGenerationId();
        this.url = url;
        this.init = init;
        this.outerSignal = init.signal ?? null;
        this.requestHeaders = { ...headersToObject(init.headers), [GENERATION_ID_HEADER]: this.id };
        this.controlHeaders = Object.fromEntries(Object.entries(this.requestHeaders)
            .filter(([name]) => name.toLowerCase() !== GENERATION_ID_HEADER.toLowerCase()
                && name.toLowerCase() !== GENERATION_CONTEXT_HEADER.toLowerCase()));
        this.controlHeaders['Content-Type'] = 'application/json';
        const context = this.outerSignal ? pendingContexts.get(this.outerSignal) : null;
        this.hasContext = Boolean(context);
        if (context) {
            context.id = this.id;
            ownedReplies.set(this.id, this);
            pendingContexts.delete(this.outerSignal);
            this.requestHeaders[GENERATION_CONTEXT_HEADER] = encodeContext(context);
        }
        this.received = 0;
        this.lastByteAt = Date.now();
        this.hasResponse = false;
        this.nextCheckAt = 0;
        this.checking = false;
        this.untracked = false;
        this.connectionLost = false;
        this.finished = false;
        /** @type {AbortController|null} */
        this.connection = null;
        this.handleAbort = () => this.cancel();
        this.outerSignal?.addEventListener('abort', this.handleAbort, { once: true });
        activeRequests.set(this.id, this);
        updateWatchdog();
        notifyGenerationActivity();
    }

    get aborted() {
        return Boolean(this.outerSignal?.aborted);
    }

    /**
     * @param {string} url
     * @param {RequestInit} init
     * @returns {Promise<Response>}
     */
    connect(url, init) {
        this.connection?.abort(reconnectReason());
        const connection = new AbortController();
        this.connection = connection;
        this.hasResponse = false;
        this.lastByteAt = Date.now();
        if (this.aborted) {
            connection.abort(abortError(this.outerSignal));
        }
        return fetch(url, { ...init, signal: connection.signal });
    }

    /**
     * @returns {Promise<Response>}
     */
    async open() {
        let response;
        try {
            response = await this.connect(this.url, { ...this.init, headers: this.requestHeaders });
            this.hasResponse = true;
        } catch (error) {
            if (this.aborted) {
                this.finish();
                throw abortError(this.outerSignal);
            }
            response = await this.resume(error);
        }
        return this.wrap(response);
    }

    /**
     * @param {{ status: number, statusText: string, headers: Headers, body: ReadableStream<Uint8Array>|null }} response
     * @returns {Response}
     */
    wrap(response) {
        if (!response.body) {
            this.finish();
            return response instanceof Response ? response : new Response(null, { status: response.status, statusText: response.statusText });
        }

        let reader = response.body.getReader();
        const body = new ReadableStream({
            pull: async (controller) => {
                while (true) {
                    let result;
                    try {
                        result = await reader.read();
                    } catch (error) {
                        if (this.aborted) {
                            this.finish();
                            controller.error(abortError(this.outerSignal));
                            return;
                        }
                        let resumed;
                        try {
                            resumed = await this.resume(error);
                        } catch (resumeError) {
                            this.finish();
                            controller.error(resumeError);
                            return;
                        }
                        reader = resumed.body.getReader();
                        continue;
                    }
                    if (result.done) {
                        this.finish();
                        controller.close();
                        return;
                    }
                    this.received += result.value.byteLength;
                    this.lastByteAt = Date.now();
                    controller.enqueue(result.value);
                    return;
                }
            },
            cancel: (reason) => {
                this.finish();
                this.connection?.abort(reason);
            },
        });

        return new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: copyResponseHeaders(response.headers),
        });
    }

    /**
     * Reattaches from the last byte received. While the tab is hidden (e.g. mobile browser
     * background suspension), failures do not burn the foreground retry budget.
     * @param {any} cause
     * @returns {Promise<{ status: number, statusText: string, headers: Headers, body: ReadableStream<Uint8Array> }>}
     */
    async resume(cause) {
        let failures = 0;
        for (let attempt = 0; failures < MAX_RESUME_ATTEMPTS && attempt < MAX_BACKGROUND_RESUME_ATTEMPTS; attempt++) {
            if (isPageHidden() && attempt > 0) {
                await waitWhileHidden(this.outerSignal);
            } else {
                const delay = RESUME_RETRY_DELAYS_MS[Math.min(attempt, RESUME_RETRY_DELAYS_MS.length - 1)];
                if (delay) {
                    await sleep(delay, this.outerSignal);
                }
            }
            if (this.aborted) {
                this.finish();
                throw abortError(this.outerSignal);
            }

            const hiddenAtStart = isPageHidden();
            const countFailure = () => {
                if (!hiddenAtStart && !isPageHidden()) {
                    failures++;
                }
            };
            let response;
            try {
                response = await this.connect(RESUME_URL, {
                    method: 'POST',
                    headers: this.controlHeaders,
                    body: JSON.stringify({ id: this.id, offset: this.received }),
                    cache: 'no-store',
                });
            } catch (error) {
                if (this.aborted) {
                    this.finish();
                    throw abortError(this.outerSignal);
                }
                countFailure();
                continue;
            }

            if (response.ok && response.body) {
                this.hasResponse = true;
                return {
                    status: Number(response.headers.get('X-Generation-Status')) || 200,
                    statusText: response.headers.get('X-Generation-Status-Text') ?? '',
                    headers: response.headers,
                    body: response.body,
                };
            }
            if (response.status >= 500 || response.status === 429) {
                countFailure();
                continue;
            }
            this.finish();
            if (this.received > 0) {
                throw connectionLostError('The server no longer holds the rest of this reply.', cause);
            }
            if (isDroppedConnection(cause)) {
                throw connectionLostError('The connection to the server was lost before the reply finished.', cause);
            }
            throw cause;
        }

        this.connectionLost = true;
        this.finish();
        throw connectionLostError('The connection to the server was lost before the reply finished.', cause);
    }

    /**
     * Stops the generation server-side and drops the connection.
     */
    cancel() {
        if (this.finished && !this.hasContext) {
            return;
        }
        this.finish();
        this.release();
        this.hasContext = false;
        this.connection?.abort(abortError(this.outerSignal));
        if (this.connectionLost) {
            return;
        }
        stoppedReplies.add(this.id);
        void this.sendCancel();
    }

    async sendCancel() {
        for (const delay of CANCEL_RETRY_DELAYS_MS) {
            if (delay) {
                await new Promise(resolve => setTimeout(resolve, delay));
            }
            try {
                const response = await fetch(CANCEL_URL, {
                    method: 'POST',
                    headers: this.controlHeaders,
                    body: JSON.stringify({ id: this.id }),
                    keepalive: true,
                });
                if (response.status < 500 && response.status !== 429) {
                    stoppedReplies.delete(this.id);
                    return;
                }
            } catch {
                // Unreachable: try again.
            }
        }
    }

    release() {
        ownedReplies.delete(this.id);
        this.outerSignal?.removeEventListener('abort', this.handleAbort);
        notifyGenerationActivity();
    }

    finish() {
        if (this.finished) {
            return;
        }
        this.finished = true;
        activeRequests.delete(this.id);
        updateWatchdog();
        if (!this.hasContext) {
            this.release();
        }
        notifyGenerationActivity();
    }

    /**
     * Drops a stale streaming connection, or immediately probes `/status` if the tab froze
     * before headers arrived (e.g. reasoning model thinking while backgrounded).
     * @param {number} [now]
     */
    reconnectIfStale(now = Date.now()) {
        if (this.finished || this.aborted) {
            return;
        }
        if (!this.hasResponse) {
            this.nextCheckAt = 0;
            this.checkIfQuiet(now, { force: true }).catch(() => undefined);
            return;
        }
        if (now - this.lastByteAt < STALE_STREAM_MS) {
            return;
        }
        this.drop(this.connection);
    }

    /**
     * @param {AbortController|null} connection
     */
    drop(connection) {
        connection?.abort(reconnectReason());
    }

    /**
     * Asks the server whether a quiet connection has fallen behind and drops it if so.
     * @param {number} [now]
     * @param {{ force?: boolean }} [options]
     * @returns {Promise<void>}
     */
    async checkIfQuiet(now = Date.now(), { force = false } = {}) {
        if (this.finished || this.aborted || this.checking || this.untracked) {
            return;
        }
        if (!force && (now - this.lastByteAt < QUIET_STREAM_MS || now < this.nextCheckAt)) {
            return;
        }
        this.checking = true;
        this.nextCheckAt = now + QUIET_STREAM_MS;
        const connection = this.connection;
        const quietSince = this.lastByteAt;
        const hadResponse = this.hasResponse;
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(new DOMException('The reply status check timed out.', 'TimeoutError')), STATUS_TIMEOUT_MS);
        let behind = false;
        try {
            const response = await fetch(STATUS_URL, {
                method: 'POST',
                headers: this.controlHeaders,
                body: JSON.stringify({ id: this.id }),
                cache: 'no-store',
                signal: timeout.signal,
            });
            if (response.status === 404) {
                if (this.hasResponse) {
                    this.untracked = true;
                }
                return;
            }
            if (!response.ok) {
                this.nextCheckAt = 0;
                return;
            }
            const status = await response.json();
            behind = Boolean(status) && (Number(status.size) > this.received || (status.headersReady && !this.hasResponse) || status.done);
        } catch {
            this.nextCheckAt = 0;
            return;
        } finally {
            clearTimeout(timer);
            this.checking = false;
        }
        if (behind && this.connection === connection && this.lastByteAt === quietSince && this.hasResponse === hadResponse && !this.finished) {
            this.drop(connection);
        }
    }
}

/**
 * Reconnects every in-flight generation that went quiet while the tab was suspended or offline.
 * @param {number} [now]
 */
export function reconnectStaleGenerations(now = Date.now()) {
    for (const request of [...activeRequests.values()]) {
        request.reconnectIfStale(now);
    }
}

function checkQuietGenerations(now = Date.now()) {
    if (isPageHidden()) {
        return;
    }
    for (const request of [...activeRequests.values()]) {
        request.checkIfQuiet(now).catch(() => undefined);
    }
}

function updateWatchdog() {
    if (activeRequests.size > 0 && !watchdogTimer) {
        watchdogTimer = setInterval(() => checkQuietGenerations(), WATCHDOG_INTERVAL_MS);
    } else if (activeRequests.size === 0 && watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
    }
}

/**
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {object} body
 * @returns {Promise<Response>}
 */
function postControl(url, headers, body) {
    return fetch(url, {
        method: 'POST',
        headers: { ...headersToObject(headers), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
    });
}

/**
 * Lists held replies for this profile that are not currently owned by this tab.
 * @param {Record<string, string>} headers
 * @returns {Promise<Array<{ id: string, status: 'running'|'finished'|'failed', attached: boolean, context: Record<string, any>, createdAt: number, finishedAt: number|null, size: number, statusCode: number|null, contentType: string|null, failureShown?: boolean }>>}
 */
export async function listRecoverableGenerations(headers) {
    const response = await postControl(LIST_URL, headers, {});
    if (response.status >= 500) {
        throw new Error(`Held reply lookup failed (${response.status})`);
    }
    if (!response.ok) {
        return [];
    }
    const data = await response.json();
    return (Array.isArray(data?.jobs) ? data.jobs : [])
        .filter(job => !activeRequests.has(job.id) && !ownedReplies.has(job.id) && !stoppedReplies.has(job.id))
        .map(job => shownFailures.has(job.id) ? { ...job, failureShown: true } : job);
}

/**
 * Checks whether the server holds more bytes for this tab's generation than were received.
 * @param {Record<string, any>|null} context
 * @param {Record<string, string>} headers
 * @returns {Promise<boolean>}
 */
export async function heldReplyHasMore(context, headers) {
    const request = ownedReplies.get(context?.id);
    if (!request) {
        return false;
    }
    try {
        const response = await postControl(STATUS_URL, headers, { id: request.id });
        if (response.status === 404) {
            return false;
        }
        if (!response.ok) {
            return true;
        }
        const status = await response.json();
        return Boolean(status) && (!status.done || Number(status.size) > request.received);
    } catch {
        return true;
    }
}

/**
 * Releases this tab's ownership claim on a generation once save/cleanup completes.
 * @param {Record<string, any>|null} context
 * @param {{ failureShown?: boolean }} [options]
 */
export function releaseGenerationContext(context, { failureShown = false } = {}) {
    if (failureShown && context?.id) {
        shownFailures.delete(context.id);
        shownFailures.add(context.id);
        if (shownFailures.size > SHOWN_FAILURE_LIMIT) {
            shownFailures.delete(shownFailures.values().next().value);
        }
    }
    ownedReplies.get(context?.id)?.release();
}

/**
 * Discards a held reply on the server once saved or rejected.
 * @param {string} id
 * @param {Record<string, string>} headers
 * @returns {Promise<Response>}
 */
export function discardGeneration(id, headers) {
    return postControl(DISCARD_URL, headers, { id });
}

/**
 * Cancels a running held reply on the server (e.g. from another tab or reopened page).
 * @param {string} id
 * @param {Record<string, string>} headers
 * @returns {Promise<Response>}
 */
export function cancelHeldGeneration(id, headers) {
    stoppedReplies.add(id);
    return postControl(CANCEL_URL, headers, { id });
}

/**
 * Opens a held reply from byte 0 as a `Response` with the original status and content type.
 * @param {string} id
 * @param {Record<string, string>} headers
 * @returns {Promise<Response>}
 */
export async function openHeldGeneration(id, headers) {
    const response = await postControl(RESUME_URL, headers, { id, offset: 0 });
    if (!response.ok) {
        throw new Error(`Held reply ${id} is gone (${response.status})`);
    }
    return new Response(response.body, {
        status: Number(response.headers.get('X-Generation-Status')) || 200,
        statusText: response.headers.get('X-Generation-Status-Text') ?? '',
        headers: copyResponseHeaders(response.headers),
    });
}

/**
 * Resumable `fetch()` wrapper for generation endpoints.
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export function fetchResumable(url, init = {}) {
    return new ResumableRequest(url, init).open();
}

if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
        if (!isPageHidden()) {
            reconnectStaleGenerations();
        }
    });
}

if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', () => {
        if (!isPageHidden()) {
            reconnectStaleGenerations();
        }
    });
    window.addEventListener('online', () => {
        if (!isPageHidden()) {
            reconnectStaleGenerations();
        }
    });
}

// Deliberately no beforeunload/pagehide cancel: replies continue running server-side when the
// tab is closed, reloaded, or killed, and recoverHeldGenerations() applies them on next visit.
