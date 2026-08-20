const EXTENSION_NAME = 'iPad Viewport & Scroll Fix';
const EXTENSION_VERSION = '0.1.3';
const STORAGE_PREFIX = 'st-ipad-scroll-anchor-v1:';
const BOTTOM_THRESHOLD = 48;
const ANCHOR_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const RESTORE_DELAYS_MS = [0, 80, 240, 600, 1200, 2200, 3600, 5200];
const OUTER_RESET_DELAYS_MS = [0, 60, 180, 420, 900];

let chatElement = null;
let scrollSaveTimer = null;
let restoreToken = 0;
let ignoreScrollSaveUntil = 0;
let outerResetFrame = null;
let anchorReapplyFrame = null;
let activeRestoreAnchor = null;
let restoreActiveUntil = 0;
let restingViewportHeight = 0;

function isAppleTouchBrowser() {
    const platform = String(navigator.platform || '');
    const userAgent = String(navigator.userAgent || '');
    return /iPad|iPhone|iPod/i.test(userAgent)
        || (platform === 'MacIntel' && Number(navigator.maxTouchPoints) > 1);
}

function waitForSillyTavern() {
    return new Promise((resolve) => {
        const check = () => {
            const context = globalThis.SillyTavern?.getContext?.();
            const chat = document.getElementById('chat');
            if (context && chat) {
                resolve({ context, chat });
                return;
            }
            setTimeout(check, 100);
        };
        check();
    });
}

function getContext() {
    return globalThis.SillyTavern?.getContext?.() || null;
}

function getChatKey() {
    const context = getContext();
    const chatId = context?.chatId;
    if (chatId === undefined || chatId === null || chatId === '') return '';
    return `${STORAGE_PREFIX}${encodeURIComponent(String(chatId))}`;
}

function getMessages() {
    return chatElement ? [...chatElement.querySelectorAll('.mes')] : [];
}

function getMessageId(message) {
    return String(
        message?.getAttribute('mesid')
        ?? message?.dataset?.mesid
        ?? message?.getAttribute('data-message-id')
        ?? '',
    );
}

function isEditableElement(element) {
    return element instanceof HTMLInputElement
        || element instanceof HTMLTextAreaElement
        || Boolean(element?.isContentEditable);
}

function captureAnchor() {
    if (!chatElement || chatElement.clientHeight < 10) return null;

    const key = getChatKey();
    if (!key) return null;

    const chatRect = chatElement.getBoundingClientRect();
    const messages = getMessages();
    const firstVisibleIndex = messages.findIndex((message) => {
        const rect = message.getBoundingClientRect();
        return rect.bottom > chatRect.top + 1 && rect.top < chatRect.bottom - 1;
    });
    const firstVisible = firstVisibleIndex >= 0 ? messages[firstVisibleIndex] : null;
    const bottomGap = chatElement.scrollHeight - chatElement.clientHeight - chatElement.scrollTop;

    return {
        key,
        value: {
            chatId: String(getContext()?.chatId ?? ''),
            savedAt: Date.now(),
            atBottom: bottomGap <= BOTTOM_THRESHOLD,
            messageId: getMessageId(firstVisible),
            messageIndex: firstVisibleIndex,
            messageOffset: firstVisible
                ? firstVisible.getBoundingClientRect().top - chatRect.top
                : 0,
            scrollTop: chatElement.scrollTop,
        },
    };
}

function saveAnchor() {
    if (performance.now() < restoreActiveUntil) return;
    if (performance.now() < ignoreScrollSaveUntil) return;
    const anchor = captureAnchor();
    if (!anchor) return;

    try {
        sessionStorage.setItem(anchor.key, JSON.stringify(anchor.value));
    } catch (error) {
        console.debug(`[${EXTENSION_NAME}] Could not save scroll anchor.`, error);
    }
}

function queueAnchorSave() {
    if (performance.now() < restoreActiveUntil) return;
    if (performance.now() < ignoreScrollSaveUntil) return;
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
        scrollSaveTimer = null;
        saveAnchor();
    }, 90);
}

function readAnchor() {
    const key = getChatKey();
    if (!key) return null;

    try {
        const value = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (!value || Date.now() - Number(value.savedAt || 0) > ANCHOR_MAX_AGE_MS) return null;
        if (String(value.chatId || '') !== String(getContext()?.chatId ?? '')) return null;
        return value;
    } catch {
        return null;
    }
}

function findAnchorMessage(anchor) {
    const messages = getMessages();
    if (anchor.messageId) {
        const byId = messages.find((message) => getMessageId(message) === String(anchor.messageId));
        if (byId) return byId;
    }

    const index = Number(anchor.messageIndex);
    return Number.isInteger(index) && index >= 0 ? messages[index] || null : null;
}

function applyAnchor(anchor) {
    if (!chatElement || !anchor || document.visibilityState === 'hidden') return false;

    ignoreScrollSaveUntil = performance.now() + 140;
    if (anchor.atBottom) {
        chatElement.scrollTop = Math.max(0, chatElement.scrollHeight - chatElement.clientHeight);
        return true;
    }

    const message = findAnchorMessage(anchor);
    if (message) {
        const currentOffset = message.getBoundingClientRect().top - chatElement.getBoundingClientRect().top;
        const delta = currentOffset - Number(anchor.messageOffset || 0);
        if (Number.isFinite(delta)) chatElement.scrollTop += delta;
        return true;
    }

    const scrollTop = Number(anchor.scrollTop);
    if (Number.isFinite(scrollTop)) {
        chatElement.scrollTop = scrollTop;
        return true;
    }

    return false;
}

function cancelRestore() {
    restoreToken += 1;
    activeRestoreAnchor = null;
    restoreActiveUntil = 0;
}

function restoreAnchor(reason = 'visible') {
    const anchor = readAnchor();
    if (!anchor) return;

    const token = ++restoreToken;
    activeRestoreAnchor = anchor;
    restoreActiveUntil = performance.now() + RESTORE_DELAYS_MS.at(-1) + 400;
    for (const delay of RESTORE_DELAYS_MS) {
        setTimeout(() => {
            if (token !== restoreToken || document.visibilityState === 'hidden') return;
            repairViewport(`${reason}:restore`);
            applyAnchor(anchor);
        }, delay);
    }

    setTimeout(() => {
        if (token !== restoreToken) return;
        activeRestoreAnchor = null;
        restoreActiveUntil = 0;
        saveAnchor();
    }, RESTORE_DELAYS_MS.at(-1) + 500);
}

function resetOuterPage(reason = 'unknown') {
    const root = document.documentElement;
    const body = document.body;
    const needsReset = Math.abs(globalThis.scrollX || 0) > 0.5
        || Math.abs(globalThis.scrollY || 0) > 0.5
        || Math.abs(root?.scrollTop || 0) > 0.5
        || Math.abs(body?.scrollTop || 0) > 0.5;

    if (!needsReset) return;
    globalThis.scrollTo(0, 0);
    if (root) root.scrollTop = 0;
    if (body) body.scrollTop = 0;
    console.debug(`[${EXTENSION_NAME}] Reset outer page after ${reason}.`);
}

function syncKeyboardViewport() {
    const root = document.documentElement;
    const viewport = globalThis.visualViewport;
    if (!viewport) return;

    const visibleHeight = Math.round(Number(viewport.height || 0));
    if (visibleHeight < 200) return;

    const editableFocused = isEditableElement(document.activeElement);
    if (!editableFocused) {
        restingViewportHeight = visibleHeight;
    }

    const referenceHeight = restingViewportHeight || Math.round(Number(globalThis.innerHeight || visibleHeight));
    const heightLoss = referenceHeight - visibleHeight;
    const keyboardOpen = editableFocused
        && heightLoss >= 180
        && visibleHeight < referenceHeight * 0.85;

    if (keyboardOpen) {
        root.style.setProperty('--st-ipad-keyboard-height', `${visibleHeight}px`);
        root.classList.add('st-ipad-keyboard-open');
    } else {
        root.classList.remove('st-ipad-keyboard-open');
        root.style.removeProperty('--st-ipad-keyboard-height');
    }
}

function repairViewport(reason = 'event') {
    syncKeyboardViewport();
    resetOuterPage(reason);
}

function queueOuterReset(reason = 'event') {
    for (const delay of OUTER_RESET_DELAYS_MS) {
        setTimeout(() => repairViewport(reason), delay);
    }
}

function handleOuterScroll() {
    if (outerResetFrame !== null) return;
    outerResetFrame = requestAnimationFrame(() => {
        outerResetFrame = null;
        repairViewport('outer-scroll');
    });
}

function handleChatScroll() {
    if (performance.now() < restoreActiveUntil && activeRestoreAnchor) {
        if (anchorReapplyFrame === null) {
            anchorReapplyFrame = requestAnimationFrame(() => {
                anchorReapplyFrame = null;
                if (performance.now() < restoreActiveUntil && activeRestoreAnchor) {
                    applyAnchor(activeRestoreAnchor);
                }
            });
        }
        return;
    }
    queueAnchorSave();
}

function handleHidden() {
    saveAnchor();
    cancelRestore();
}

function handleVisible(reason) {
    queueOuterReset(reason);
    restoreAnchor(reason);
}

function bindEvents() {
    chatElement.addEventListener('scroll', handleChatScroll, { passive: true });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') handleHidden();
        else handleVisible('visibilitychange');
    });
    globalThis.addEventListener('pagehide', handleHidden, { passive: true });
    globalThis.addEventListener('pageshow', () => handleVisible('pageshow'), { passive: true });
    globalThis.addEventListener('blur', saveAnchor, { passive: true });
    globalThis.addEventListener('focus', () => handleVisible('focus'), { passive: true });

    globalThis.addEventListener('scroll', handleOuterScroll, { passive: true });
    globalThis.addEventListener('resize', () => queueOuterReset('resize'), { passive: true });
    globalThis.addEventListener('orientationchange', () => handleVisible('orientationchange'), { passive: true });
    document.addEventListener('touchend', () => queueOuterReset('touchend'), { passive: true });
    document.addEventListener('focusin', () => queueOuterReset('focusin'), { passive: true });
    document.addEventListener('focusout', () => queueOuterReset('focusout'), { passive: true });

    globalThis.visualViewport?.addEventListener('resize', () => queueOuterReset('visual-viewport-resize'), { passive: true });
    globalThis.visualViewport?.addEventListener('scroll', () => queueOuterReset('visual-viewport-scroll'), { passive: true });

    const cancelForUser = () => cancelRestore();
    chatElement.addEventListener('touchstart', cancelForUser, { passive: true });
    chatElement.addEventListener('pointerdown', cancelForUser, { passive: true });
    chatElement.addEventListener('wheel', cancelForUser, { passive: true });
}

async function init() {
    if (!isAppleTouchBrowser()) {
        console.info(`[${EXTENSION_NAME}] Not an iPhone/iPad browser; fix remains inactive.`);
        return;
    }

    const ready = await waitForSillyTavern();
    chatElement = ready.chat;
    document.documentElement.classList.add('st-ipad-viewport-fix');
    restingViewportHeight = Math.round(Number(globalThis.visualViewport?.height || globalThis.innerHeight || 0));
    bindEvents();
    queueOuterReset('startup');
    setTimeout(() => restoreAnchor('startup'), 250);
    console.info(`[${EXTENSION_NAME}] v${EXTENSION_VERSION} active.`);
}

init().catch((error) => console.error(`[${EXTENSION_NAME}] Failed to initialize.`, error));
