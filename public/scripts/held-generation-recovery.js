/** Compact text identity (FNV-1a 32-bit); stale-edit guard, not a security hash. */
function fingerprint(text) {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    }
    return `${text.length}:${hash >>> 0}`;
}

/**
 * Captures compact offsets and hashes of the anchor message so the header stays tiny.
 * @param {Record<string, any>|null|undefined} message
 */
export function captureRecoveryAnchor(message) {
    const text = String(message?.mes ?? '');
    const reasoning = String(message?.extra?.reasoning ?? '');
    return {
        textHash: fingerprint(text),
        prefixLength: text.length,
        reasoningLength: reasoning.length,
        reasoningHash: fingerprint(reasoning),
        swipeId: message?.swipe_id ?? 0,
    };
}

/**
 * Checks whether a held generation context matches the currently open solo or group chat.
 * @param {Record<string, any>|null|undefined} context
 * @param {{ chatId: string|null, characterAvatar: string|null, groupId: string|null }} current
 * @returns {boolean}
 */
export function matchesHeldGenerationChat(context, current) {
    if (!context || ![1, 2].includes(context.v)) {
        return false;
    }
    if (context.chatId !== current.chatId) {
        return false;
    }
    if (context.groupId) {
        return Boolean(current.groupId) && String(context.groupId) === String(current.groupId);
    }
    return !current.groupId && Boolean(current.characterAvatar) && context.characterAvatar === current.characterAvatar;
}

/**
 * Decides whether a retained reply can still be applied to `chat` without overwriting later edits.
 * @param {Array<Record<string, any>>} chat
 * @param {Record<string, any>} context
 * @param {string} id
 * @returns {{ type: string, prefix?: string, reasoningPrefix?: string }|null}
 */
export function getHeldReplyTarget(chat, context, id) {
    if (chat.some(message => message?.extra?.resumable_generation_id === id
        || message?.swipe_info?.some(info => info?.extra?.resumable_generation_id === id))) {
        return { type: 'saved' };
    }
    const anchor = chat[context.chatLength - 1];
    const last = chat.at(-1);
    const identity = context.anchor;
    const sameStart = message => Boolean(message) && !message.is_user
        && new Date(message.gen_started).getTime() === context.startedAt;
    const anchorMatches = context.chatLength === 0
        ? chat.length === 0
        : Boolean(anchor)
            && (anchor.send_date ?? null) === context.lastSendDate
            && Boolean(anchor.is_user) === context.lastIsUser
            && (!identity || fingerprint(String(anchor.mes ?? '')) === identity.textHash);
    const regenerate = context.type === 'regenerate' && context.replaceTail === true;
    const replacesTail = regenerate || ['swipe', 'continue'].includes(context.type);

    if (!replacesTail) {
        if (!anchorMatches) {
            return null;
        }
        if (chat.length === context.chatLength) {
            return { type: 'normal' };
        }
        if (chat.length === context.chatLength + 1 && sameStart(last)) {
            return { type: 'appendFinal', reasoningPrefix: '' };
        }
        return null;
    }

    if (chat.length !== context.chatLength || last?.is_user) {
        return null;
    }
    if (regenerate) {
        if (sameStart(last)) {
            return { type: 'appendFinal', reasoningPrefix: '' };
        }
        return anchorMatches && (!identity || (last.swipe_id ?? 0) === identity.swipeId) ? { type: 'regenerate' } : null;
    }
    if (identity && (last.swipe_id ?? 0) !== identity.swipeId
        && !(context.type === 'swipe' && sameStart(last) && last.swipe_id === last.swipes?.length - 1)) {
        return null;
    }
    if (!anchorMatches && !sameStart(last)) {
        return null;
    }
    if (context.type === 'swipe') {
        return { type: sameStart(last) ? 'appendFinal' : 'swipe', reasoningPrefix: '' };
    }
    if (!identity) {
        return anchorMatches ? { type: 'continue' } : null;
    }
    const prefix = String(last.mes ?? '').slice(0, identity.prefixLength);
    const reasoningPrefix = String(last.extra?.reasoning ?? '').slice(0, identity.reasoningLength);
    if (fingerprint(prefix) !== identity.textHash || fingerprint(reasoningPrefix) !== identity.reasoningHash) {
        return null;
    }
    return { type: 'appendFinal', prefix, reasoningPrefix };
}
