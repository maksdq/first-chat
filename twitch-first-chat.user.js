// ==UserScript==
// @name         Twitch Instant First Message on Stream Start (with Dashboard Support)
// @namespace    http://tampermonkey.net/
// @version      1.8
// @description  Миттєве повідомлення при старті стріму на звичайному каналі та в Дашборді (Stream Manager)
// @author       You
// @icon         https://raw.githubusercontent.com/maksdq/first-chat/main/icon.png
// @updateURL    https://raw.githubusercontent.com/maksdq/first-chat/main/twitch-first-chat.user.js
// @downloadURL  https://raw.githubusercontent.com/maksdq/first-chat/main/twitch-first-chat.user.js
// @match        https://www.twitch.tv/*
// @match        https://dashboard.twitch.tv/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function() {
    'use strict';

    let targetMessage = localStorage.getItem('twitch_auto_msg') || 'Привіт! Гарного стріму!';
    let isEnabled = localStorage.getItem('twitch_auto_enabled') !== 'false';
    let isCollapsed = localStorage.getItem('twitch_widget_collapsed') === 'true';

    let savedPosX = parseInt(localStorage.getItem('twitch_widget_pos_x')) || 20;
    let savedPosY = parseInt(localStorage.getItem('twitch_widget_pos_y')) || (window.innerHeight - 240);

    // Стан: 'INIT' | 'ARMED_WAITING' | 'ALREADY_LIVE' | 'SENT'
    let trackerState = 'INIT';

    function isDashboard() {
        return window.location.hostname.includes('dashboard.twitch.tv');
    }

    function getChannelName() {
        const parts = window.location.pathname.split('/').filter(Boolean);
        if (!parts.length) return null;

        if (isDashboard()) {
            // URL виду: /u/<username>/stream-manager
            if (parts[0] === 'u' && parts[1]) {
                return parts[1].toLowerCase();
            }
            return parts[0].toLowerCase();
        }

        const name = parts[0].toLowerCase();
        if (['directory', 'videos', 'settings', 'p', 'subscriptions'].includes(name)) return null;
        return name;
    }

    // --- Відправка повідомлення в чат ---
    async function sendChatMessage(text) {
        const chatInput = document.querySelector('[data-a-target="chat-input"]');
        if (!chatInput) return { success: false, reason: 'Чат не знайдено' };

        // 1. Через внутрішній React Fiber Твіча
        try {
            const fiberKey = Object.keys(chatInput).find(k => k.startsWith('__reactFiber$'));
            if (fiberKey) {
                let fiber = chatInput[fiberKey];
                let attempts = 0;
                while (fiber && attempts < 100) {
                    attempts++;
                    const props = fiber.memoizedProps;
                    if (props) {
                        if (typeof props.onSendMessage === 'function') {
                            props.onSendMessage(text);
                            return { success: true };
                        }
                        if (typeof props.sendMessage === 'function') {
                            props.sendMessage(text);
                            return { success: true };
                        }
                    }
                    fiber = fiber.return;
                }
            }
        } catch (e) {
            console.warn('[Auto-Message] Fiber error:', e);
        }

        // 2. Резервна емуляція вводу
        chatInput.focus();
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, text);
        chatInput.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));

        await new Promise(r => setTimeout(r, 100));

        const sendBtn = document.querySelector('[data-a-target="chat-send-button"]');
        if (sendBtn && !sendBtn.disabled) {
            sendBtn.click();
            return { success: true };
        }

        const eventParams = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
        chatInput.dispatchEvent(new KeyboardEvent('keydown', eventParams));
        chatInput.dispatchEvent(new KeyboardEvent('keypress', eventParams));
        chatInput.dispatchEvent(new KeyboardEvent('keyup', eventParams));

        return { success: true };
    }

    // --- Перевірка статусу в Дашборді (Creator Dashboard) ---
    function isDashboardLive() {
        // 1. Шукаємо індикатори статусу стріму в інтерфейсі дашборду
        const statusIndicators = Array.from(document.querySelectorAll(
            '[data-a-target="stream-status-indicator"], [data-test-selector="stream-status-indicator"], [data-a-target="stream-status"], [class*="stream-status"]'
        ));

        for (const el of statusIndicators) {
            const text = el.textContent.trim().toLowerCase();
            if (text.includes('offline') || text.includes('офлайн')) return false;
            if (text.includes('live') || text.includes('ефір') || text.includes('в ефірі')) return true;
        }

        // 2. Перевіряємо панель статистики у верхній частині дашборду
        const statsBar = document.querySelector('[data-test-selector="stream-stats-bar"], [data-a-target="stream-stats"], header');
        if (statsBar) {
            const t = statsBar.textContent.toLowerCase();
            if (t.includes('offline') || t.includes('офлайн')) return false;
            if (t.includes('live') || t.includes('ефір') || t.includes('в ефірі')) return true;
        }

        // 3. Наявність бейджа ефіру поза полем чату
        const liveBadge = document.querySelector('[data-a-target="animated-channel-status-ball"], .live-indicator-container');
        if (liveBadge && !liveBadge.closest('[data-a-target="chat-input"], .chat-room')) {
            return true;
        }

        // 4. Пошук текстових міток статусу
        const labels = Array.from(document.querySelectorAll('span, div, p'));
        for (const el of labels) {
            if (el.children.length === 0) {
                const val = el.textContent.trim().toUpperCase();
                if (val === 'OFFLINE' || val === 'ОФЛАЙН') {
                    if (!el.closest('[data-a-target="chat-input"], .chat-room')) return false;
                }
                if (val === 'LIVE' || val === 'ЕФІР' || val === 'В ЕФІРІ') {
                    if (!el.closest('[data-a-target="chat-input"], button, .chat-room')) return true;
                }
            }
        }

        return false;
    }

    // --- Перевірка статусу на звичайній сторінці каналу ---
    function isChannelPageLive() {
        const currentChannel = getChannelName();
        if (!currentChannel) return false;

        const mainArea = document.querySelector('main');
        if (!mainArea) return false;

        // Якщо в плеєрі є смуга перемотування — це запис/трейлер
        if (mainArea.querySelector('[data-a-target="player-seekbar"]')) return false;

        // Шукаємо плашку "ЕФІР" / "LIVE" у заголовку (ігноруємо бічний сайдбар)
        const liveBadges = Array.from(mainArea.querySelectorAll('.live-indicator-container, [data-a-target="stream-type-indicator"]'));
        for (const badge of liveBadges) {
            if (!badge.closest('.side-nav, [data-a-target="side-nav-bar"], [data-a-target="shelf"], [data-a-target="carousel"]')) {
                const rect = badge.getBoundingClientRect();
                if (rect.top < window.innerHeight && rect.top > 0) {
                    if (/live|ефір/i.test(badge.textContent || '')) return true;
                }
            }
        }

        // Червона крапка/напис під аватаркою поточного стрімера
        const avatarLinks = Array.from(mainArea.querySelectorAll(`a[href*="/${currentChannel}"]`));
        for (const link of avatarLinks) {
            if (link.closest('.side-nav, [data-a-target="side-nav-bar"], [data-a-target="shelf"]')) continue;
            const container = link.closest('.channel-info-content') || link.parentElement;
            if (container) {
                const liveDot = container.querySelector('[data-a-target="animated-channel-status-ball"]');
                const liveText = container.querySelector('[data-a-target="channel-status-text-indicator"], .tw-channel-status-text-indicator');
                if (liveDot) return true;
                if (liveText && /live|ефір/i.test(liveText.textContent || '')) return true;
            }
        }

        return false;
    }

    function isStreamLive() {
        return isDashboard() ? isDashboardLive() : isChannelPageLive();
    }

    // Інтерфейс віджета
    function createSettingsWidget() {
        if (document.getElementById('instant-msg-widget')) return;

        const posX = Math.min(Math.max(10, savedPosX), window.innerWidth - 270);
        const posY = Math.min(Math.max(10, savedPosY), window.innerHeight - 240);

        const widget = document.createElement('div');
        widget.id = 'instant-msg-widget';
        widget.style.cssText = `
            position: fixed;
            left: ${posX}px;
            top: ${posY}px;
            background: #18181b;
            color: #efeff1;
            border-radius: 8px;
            border: 1px solid #772ce8;
            box-shadow: 0 6px 18px rgba(0,0,0,0.6);
            z-index: 999999;
            font-family: Inter, sans-serif;
            font-size: 13px;
            user-select: none;
            transition: width 0.2s, height 0.2s;
            overflow: hidden;
            width: ${isCollapsed ? '44px' : '260px'};
            height: ${isCollapsed ? '44px' : 'auto'};
        `;

        const badgeLabel = isDashboard() ? 'Dashboard Mode' : 'Auto-Message';

        widget.innerHTML = `
            <div id="instant-msg-header" style="
                display: flex; justify-content: space-between; align-items: center; padding: 10px 12px; background: #1f1f23; cursor: grab;
                border-bottom: ${isCollapsed ? 'none' : '1px solid #2d2d35'};
            ">
                <div style="display: flex; align-items: center; gap: 6px; font-weight: bold;">
                    <span style="color: #bf94ff; font-size: 15px;">⚡</span>
                    <span id="instant-msg-title" style="display: ${isCollapsed ? 'none' : 'inline'}; font-size: 12px;">${badgeLabel}</span>
                    <span id="instant-status-dot" style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #adadb8;"></span>
                </div>
                <button id="instant-msg-collapse-btn" title="Згорнути / Розгорнути" style="
                    background: transparent; border: none; color: #adadb8; cursor: pointer; font-size: 14px; font-weight: bold; padding: 0 4px; line-height: 1;
                ">${isCollapsed ? '+' : '—'}</button>
            </div>

            <div id="instant-msg-body" style="
                display: ${isCollapsed ? 'none' : 'flex'}; flex-direction: column; gap: 8px; padding: 12px;
            ">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <span style="font-size: 12px; color: #adadb8;">Активувати:</span>
                    <label style="cursor: pointer; font-size: 12px; display: flex; align-items: center; gap: 4px;">
                        <input type="checkbox" id="auto-msg-toggle" ${isEnabled ? 'checked' : ''}>
                        Увімкнено
                    </label>
                </div>
                <input type="text" id="auto-msg-text" value="${targetMessage.replace(/"/g, '&quot;')}"
                    placeholder="Текст повідомлення..."
                    style="background: #0e0e10; border: 1px solid #464649; color: white; padding: 6px 8px; border-radius: 4px; outline: none; font-size: 12px; user-select: text;">

                <div style="display: flex; gap: 6px;">
                    <button id="auto-msg-arm-btn" style="
                        flex: 1; background: #26262c; color: #bf94ff; border: 1px solid #772ce8; border-radius: 4px; padding: 5px; font-size: 11px; font-weight: bold; cursor: pointer;
                    ">🔄 Чекати старт</button>
                    <button id="auto-msg-test-btn" style="
                        flex: 1; background: #772ce8; color: white; border: none; border-radius: 4px; padding: 5px; font-size: 11px; font-weight: bold; cursor: pointer;
                    ">🚀 Тест</button>
                </div>

                <div id="auto-msg-status" style="font-size: 11px; color: #adadb8; word-break: break-word;">Визначення статусу...</div>
            </div>
        `;

        document.body.appendChild(widget);

        // Перетягування
        const header = document.getElementById('instant-msg-header');
        let isDragging = false;
        let startX, startY, initLeft, initTop;

        header.addEventListener('mousedown', (e) => {
            if (e.target.tagName === 'BUTTON') return;
            isDragging = true;
            header.style.cursor = 'grabbing';
            startX = e.clientX;
            startY = e.clientY;
            initLeft = widget.offsetLeft;
            initTop = widget.offsetTop;

            function onMouseMove(event) {
                if (!isDragging) return;
                let newLeft = Math.max(10, Math.min(window.innerWidth - widget.offsetWidth - 10, initLeft + (event.clientX - startX)));
                let newTop = Math.max(10, Math.min(window.innerHeight - widget.offsetHeight - 10, initTop + (event.clientY - startY)));
                widget.style.left = `${newLeft}px`;
                widget.style.top = `${newTop}px`;
            }

            function onMouseUp() {
                if (isDragging) {
                    isDragging = false;
                    header.style.cursor = 'grab';
                    localStorage.setItem('twitch_widget_pos_x', widget.offsetLeft);
                    localStorage.setItem('twitch_widget_pos_y', widget.offsetTop);
                    window.removeEventListener('mousemove', onMouseMove);
                    window.removeEventListener('mouseup', onMouseUp);
                }
            }

            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        });

        // Згортання
        const collapseBtn = document.getElementById('instant-msg-collapse-btn');
        const body = document.getElementById('instant-msg-body');
        const title = document.getElementById('instant-msg-title');

        function toggleCollapse() {
            isCollapsed = !isCollapsed;
            localStorage.setItem('twitch_widget_collapsed', isCollapsed);
            if (isCollapsed) {
                body.style.display = 'none';
                title.style.display = 'none';
                header.style.borderBottom = 'none';
                widget.style.width = '44px';
                widget.style.height = '44px';
                collapseBtn.textContent = '+';
            } else {
                body.style.display = 'flex';
                title.style.display = 'inline';
                header.style.borderBottom = '1px solid #2d2d35';
                widget.style.width = '260px';
                widget.style.height = 'auto';
                collapseBtn.textContent = '—';
            }
        }

        collapseBtn.addEventListener('click', toggleCollapse);
        header.addEventListener('dblclick', toggleCollapse);

        document.getElementById('auto-msg-arm-btn').addEventListener('click', () => {
            trackerState = 'ARMED_WAITING';
            renderStatus();
        });

        document.getElementById('auto-msg-test-btn').addEventListener('click', async () => {
            const status = document.getElementById('auto-msg-status');
            status.textContent = 'Тестова відправка...';
            status.style.color = '#bf94ff';
            const res = await sendChatMessage(targetMessage);
            if (res.success) {
                status.textContent = '✅ Надіслано!';
                status.style.color = '#00f59b';
            } else {
                status.textContent = `❌ Помилка: ${res.reason}`;
                status.style.color = '#eb0400';
            }
        });

        document.getElementById('auto-msg-toggle').addEventListener('change', (e) => {
            isEnabled = e.target.checked;
            localStorage.setItem('twitch_auto_enabled', isEnabled);
            renderStatus();
        });

        const input = document.getElementById('auto-msg-text');
        input.addEventListener('change', (e) => {
            targetMessage = e.target.value;
            localStorage.setItem('twitch_auto_msg', targetMessage);
        });
        input.addEventListener('mousedown', (e) => e.stopPropagation());
    }

    function renderStatus() {
        const el = document.getElementById('auto-msg-status');
        const dot = document.getElementById('instant-status-dot');
        if (!el || !dot) return;

        if (!isEnabled) {
            el.textContent = '⏸️ Вимкнено';
            el.style.color = '#adadb8';
            dot.style.background = '#adadb8';
            return;
        }

        switch (trackerState) {
            case 'INIT':
                el.textContent = '⏳ Визначення статусу...';
                el.style.color = '#adadb8';
                dot.style.background = '#adadb8';
                break;
            case 'ALREADY_LIVE':
                el.textContent = '⚠️ Стрім вже йде (пропущено)';
                el.style.color = '#eb0400';
                dot.style.background = '#eb0400';
                break;
            case 'ARMED_WAITING':
                el.textContent = '🟢 На варті (чекаю старт ефіру)';
                el.style.color = '#00f59b';
                dot.style.background = '#00f59b';
                break;
            case 'SENT':
                el.textContent = '✅ Відправлено при старті!';
                el.style.color = '#00f59b';
                dot.style.background = '#00f59b';
                break;
        }
    }

    function checkChannelState() {
        if (trackerState === 'SENT' || !isEnabled) return;

        const isLive = isStreamLive();

        // Початкова ініціалізація
        if (trackerState === 'INIT') {
            const isLoaded = isDashboard() ?
                Boolean(document.querySelector('[data-a-target="chat-input"]') || document.querySelector('[data-a-target="stream-status-indicator"]')) :
                Boolean(document.querySelector('main [data-a-target="stream-title"]') || document.querySelector('main h2') || document.querySelector('main [data-a-target="user-channel-name"]'));

            if (isLoaded) {
                if (isLive) {
                    trackerState = 'ALREADY_LIVE';
                } else {
                    trackerState = 'ARMED_WAITING';
                }
                renderStatus();
            }
            return;
        }

        // Стрім щойно почався (перехід з очікування в ефір)
        if (trackerState === 'ARMED_WAITING' && isLive) {
            trackerState = 'SENT';
            renderStatus();
            console.log('[Auto-Message] ⚡ Стрім почався! Відправляємо повідомлення в чат!');

            sendChatMessage(targetMessage).then((res) => {
                if (!res.success) {
                    const el = document.getElementById('auto-msg-status');
                    if (el) el.textContent = `❌ Помилка: ${res.reason}`;
                }
            });
        }
    }

    function init() {
        createSettingsWidget();
        renderStatus();

        const observer = new MutationObserver(() => {
            checkChannelState();
        });

        observer.observe(document.body, { childList: true, subtree: true });

        const poller = setInterval(() => {
            checkChannelState();
            if (trackerState === 'SENT') {
                clearInterval(poller);
            }
        }, 300);
    }

    setTimeout(init, 500);
})();