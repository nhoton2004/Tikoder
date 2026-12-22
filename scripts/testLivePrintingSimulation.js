'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');

const root = path.resolve(__dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'public', 'js', 'dashboard.js'), 'utf8');
const ChatConfirm = require('../public/js/chat-confirm');

function createIsolatedLiveStore(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tikoder-live-print-sim-'));
    const filename = path.join(root, 'utils', 'liveSessionStore.js');
    const source = fs.readFileSync(filename, 'utf8')
        .replace(
            "const DATA_DIR = path.join(__dirname, '..', 'data', 'live-sessions');",
            `const DATA_DIR = ${JSON.stringify(directory)};`
        )
        .replace(
            "const HISTORY_DIR = path.join(__dirname, '..', 'data', 'live-history');",
            `const HISTORY_DIR = ${JSON.stringify(path.join(directory, 'index'))};`
        )
        .replace(
            "const ARCHIVE_DIR = path.join(__dirname, '..', 'archive', 'live-history');",
            `const ARCHIVE_DIR = ${JSON.stringify(path.join(directory, 'archive'))};`
        );
    const mod = { exports: {} };
    vm.runInNewContext(source, {
        setTimeout,
        clearTimeout,
        process,
        require: createRequire(filename),
        module: mod,
        __dirname: path.dirname(filename),
        console
    });
    const store = mod.exports;
    t.after(async () => {
        await store.dispose();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return { store, directory };
}

function createMockThermalPrinter(delayFn = () => 0) {
    const executedReceipts = [];
    let currentLines = [];
    let pendingText = '';
    const printer = {
        clear() {
            currentLines = [];
            pendingText = '';
        },
        alignCenter() {},
        alignLeft() {},
        alignRight() {},
        setTextNormal() {},
        setTextDoubleHeight() {},
        setTextDoubleWidth() {},
        setTextQuadArea() {},
        bold() {},
        print(val = '') {
            pendingText += String(val);
        },
        println(val = '') {
            currentLines.push(pendingText + String(val));
            pendingText = '';
        },
        cut() {},
        async execute() {
            const snapshot = [...currentLines];
            const ms = delayFn(executedReceipts.length);
            if (ms > 0) {
                await new Promise(resolve => setTimeout(resolve, ms));
            }
            executedReceipts.push(snapshot);
        }
    };
    return { printer, executedReceipts };
}

function createMiniDom() {
    function toDataKey(attr) {
        return attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    }
    function toDataAttr(prop) {
        return 'data-' + prop.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
    }

    class ClassList {
        constructor(el) {
            this.el = el;
            this.set = new Set();
        }
        syncFromString(str) {
            this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
        }
        toString() {
            return [...this.set].join(' ');
        }
        add(...names) {
            names.forEach(n => { if (n) this.set.add(n); });
        }
        remove(...names) {
            names.forEach(n => this.set.delete(n));
        }
        contains(name) {
            return this.set.has(name);
        }
        toggle(name, force) {
            const shouldHave = force === undefined ? !this.set.has(name) : Boolean(force);
            if (shouldHave) this.set.add(name);
            else this.set.delete(name);
            return shouldHave;
        }
    }

    class MiniElement {
        constructor(tagName = 'div') {
            this.tagName = String(tagName).toUpperCase();
            this.children = [];
            this.parentElement = null;
            this.attributes = new Map();
            this.listeners = new Map();
            this.style = {};
            this._classList = new ClassList(this);
            this._textContent = '';
            this._innerHTML = '';
            this.disabled = false;
            this.hidden = false;
            this.value = '';
            this.src = '';
            this.title = '';
            this.type = '';
            this.onclick = null;
            const self = this;
            this.dataset = new Proxy({}, {
                get(_, prop) {
                    if (typeof prop !== 'string') return undefined;
                    const attr = toDataAttr(prop);
                    return self.attributes.has(attr) ? self.attributes.get(attr) : undefined;
                },
                set(_, prop, val) {
                    self.attributes.set(toDataAttr(String(prop)), String(val));
                    return true;
                },
                deleteProperty(_, prop) {
                    self.attributes.delete(toDataAttr(String(prop)));
                    return true;
                }
            });
        }
        get id() { return this.attributes.get('id') || ''; }
        set id(val) {
            if (val === '' || val === null || val === undefined) this.attributes.delete('id');
            else this.attributes.set('id', String(val));
        }
        get className() { return this._classList.toString(); }
        set className(val) { this._classList.syncFromString(val); }
        get classList() { return this._classList; }
        get textContent() {
            if (this.children.length) return this.children.map(c => c.textContent).join('');
            return this._textContent;
        }
        set textContent(val) {
            this.children.forEach(c => { c.parentElement = null; });
            this.children = [];
            this._innerHTML = '';
            this._textContent = String(val ?? '');
        }
        get innerHTML() { return this._innerHTML; }
        set innerHTML(val) {
            this.children.forEach(c => { c.parentElement = null; });
            this.children = [];
            this._textContent = '';
            this._innerHTML = String(val ?? '');
        }
        get firstElementChild() { return this.children[0] || null; }
        get lastChild() {
            if (this.children.length) return this.children[this.children.length - 1];
            if (!this._lastTextNode) this._lastTextNode = { textContent: '' };
            return this._lastTextNode;
        }
        setAttribute(name, val) {
            if (name === 'id') { this.id = val; return; }
            if (name === 'class') { this.className = val; return; }
            this.attributes.set(name, String(val));
        }
        getAttribute(name) {
            if (name === 'id') return this.id || null;
            if (name === 'class') return this.className || null;
            return this.attributes.has(name) ? this.attributes.get(name) : null;
        }
        removeAttribute(name) {
            this.attributes.delete(name);
        }
        appendChild(child) {
            if (!child) return child;
            if (child.parentElement) child.parentElement.removeChild(child);
            child.parentElement = this;
            this.children.push(child);
            return child;
        }
        append(...nodes) {
            nodes.forEach(n => {
                if (typeof n === 'string') {
                    const span = new MiniElement('span');
                    span.textContent = n;
                    this.appendChild(span);
                } else if (n) {
                    this.appendChild(n);
                }
            });
        }
        after(node) {
            if (!this.parentElement || !node) return;
            if (node.parentElement) node.parentElement.removeChild(node);
            const idx = this.parentElement.children.indexOf(this);
            node.parentElement = this.parentElement;
            this.parentElement.children.splice(idx + 1, 0, node);
        }
        replaceChild(newChild, oldChild) {
            const idx = this.children.indexOf(oldChild);
            if (idx === -1) return oldChild;
            if (newChild.parentElement) newChild.parentElement.removeChild(newChild);
            oldChild.parentElement = null;
            newChild.parentElement = this;
            this.children[idx] = newChild;
            return oldChild;
        }
        removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx > -1) {
                this.children.splice(idx, 1);
                child.parentElement = null;
            }
            return child;
        }
        remove() {
            if (this.parentElement) this.parentElement.removeChild(this);
        }
        addEventListener(event, handler) {
            const list = this.listeners.get(event) || [];
            list.push(handler);
            this.listeners.set(event, list);
        }
        click() {
            if (this.disabled) return;
            const ev = { target: this, stopPropagation() {}, preventDefault() {} };
            (this.listeners.get('click') || []).forEach(fn => fn(ev));
            if (typeof this.onclick === 'function') this.onclick(ev);
        }
        matches(selector) {
            const clean = selector.trim();
            if (clean.startsWith('#')) {
                return this.id === clean.slice(1);
            }
            let rest = clean;
            const tagMatch = rest.match(/^[a-zA-Z0-9]+/);
            if (tagMatch) {
                if (this.tagName !== tagMatch[0].toUpperCase()) return false;
                rest = rest.slice(tagMatch[0].length);
            }
            const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="((?:\\"|[^"])*)")?\]/g;
            let attrMatch;
            while ((attrMatch = attrRegex.exec(rest)) !== null) {
                const attrName = attrMatch[1];
                const expected = attrMatch[2] !== undefined ? attrMatch[2].replace(/\\(.)/g, '$1') : undefined;
                const actual = this.getAttribute(attrName);
                if (actual === null) return false;
                if (expected !== undefined && actual !== expected) return false;
            }
            const withoutAttrs = rest.replace(attrRegex, '');
            const classRegex = /\.([a-zA-Z0-9_-]+)/g;
            let classMatch;
            while ((classMatch = classRegex.exec(withoutAttrs)) !== null) {
                if (!this.classList.contains(classMatch[1])) return false;
            }
            return true;
        }
        querySelectorAll(selector) {
            const parts = selector.trim().split(/\s+/);
            const walk = (rootNode, part) => {
                const found = [];
                for (const child of rootNode.children) {
                    if (child.matches(part)) found.push(child);
                    found.push(...walk(child, part));
                }
                return found;
            };
            let current = [this];
            for (const part of parts) {
                const next = [];
                for (const node of current) {
                    for (const match of walk(node, part)) {
                        if (!next.includes(match)) next.push(match);
                    }
                }
                current = next;
            }
            return current;
        }
        querySelector(selector) {
            return this.querySelectorAll(selector)[0] || null;
        }
        closest(selector) {
            let cur = this;
            while (cur) {
                if (cur.matches && cur.matches(selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }
    }

    const rootBody = new MiniElement('body');
    const chatFeed = new MiniElement('div');
    chatFeed.id = 'chat-feed';
    const statusMsg = new MiniElement('div');
    statusMsg.id = 'status-msg';
    const kpiStatus = new MiniElement('strong');
    kpiStatus.id = 'kpi-status';
    const btnConnect = new MiniElement('button');
    btnConnect.id = 'btn-connect';
    const btnEndLive = new MiniElement('button');
    btnEndLive.id = 'btn-end-live';
    const tiktokIdInput = new MiniElement('input');
    tiktokIdInput.id = 'tiktok-id';
    const pageLiveStatus = new MiniElement('span');
    pageLiveStatus.id = 'page-live-status';

    const livePanel = new MiniElement('section');
    livePanel.id = 'live-current-orders-panel';
    livePanel.setAttribute('data-current-orders-panel', '');
    const liveEmpty = new MiniElement('div');
    liveEmpty.setAttribute('data-current-orders-empty', '');
    const liveGrid = new MiniElement('div');
    liveGrid.setAttribute('data-current-orders-grid', '');
    liveGrid.insertAdjacentHTML = function (_, html) {
        this._innerHTML += html;
    };
    livePanel.append(liveEmpty, liveGrid);

    rootBody.append(chatFeed, statusMsg, kpiStatus, btnConnect, btnEndLive, tiktokIdInput, pageLiveStatus, livePanel);

    const document = {
        body: rootBody,
        createElement: tag => new MiniElement(tag),
        getElementById: id => rootBody.querySelector(`#${id}`),
        querySelector: sel => rootBody.querySelector(sel),
        querySelectorAll: sel => rootBody.querySelectorAll(sel)
    };

    return {
        MiniElement,
        document,
        chatFeed,
        statusMsg,
        kpiStatus,
        btnConnect,
        btnEndLive,
        tiktokIdInput,
        pageLiveStatus,
        livePanel,
        liveGrid
    };
}

function createFullSimulationHarness(t) {
    const { store, directory } = createIsolatedLiveStore(t);
    const { printer, executedReceipts } = createMockThermalPrinter();
    const runtimeByUser = new Map();
    const connectors = [];
    const clientHandlers = new Map();
    const historyDirectory = path.join(directory, 'history');
    fs.mkdirSync(historyDirectory);
    fs.mkdirSync(path.join(historyDirectory, 'shop_uid'));

    class FakeTikTokConnector extends EventEmitter {
        constructor(id) {
            super();
            this.id = id;
            connectors.push(this);
        }
        connect() {
            return Promise.resolve({ roomId: 'room_sim_123' });
        }
        disconnect() {
            this.emit('disconnected');
        }
    }

    const unrefTimeout = (fn, ms, ...args) => {
        const timer = setTimeout(fn, ms, ...args);
        if (timer && typeof timer.unref === 'function') timer.unref();
        return timer;
    };

    let serverConnectHandler;
    const serverContext = {
        Intl,
        Date,
        Promise,
        Object,
        Array,
        Number,
        String,
        Boolean,
        JSON,
        Math,
        RegExp,
        Set,
        Map,
        Error,
        console: { log() {}, error() {}, warn() {} },
        setTimeout: unrefTimeout,
        clearTimeout,
        printer,
        shopName: 'TIKODER SHOP',
        printerInterface: 'tcp://127.0.0.1:9100',
        tiktokSignApiKey: '',
        SignConfig: {},
        liveSessionStore: store,
        liveRuntimeByUser: runtimeByUser,
        WebcastPushConnection: FakeTikTokConnector,
        customerStore: {
            normalizeTikTokUsername: value => String(value ?? '').trim().replace(/^@+/, '').replace(/\s+/g, '').toLowerCase()
        },
        normalizeDisplayText: value => String(value ?? '').replace(/\s+/g, ' ').trim(),
        cleanDisplayText: value => String(value ?? '').replace(/\s+/g, ' ').trim(),
        normalizeOrderCustomerName: (name, username) => String(name || `@${username}`),
        displayFallbackFromUsername: value => '@' + value,
        isAdminOrSuperAdmin: () => false,
        getUserRoom: id => id,
        emitToUser: (uid, event, payload) => {
            const handler = clientHandlers.get(event);
            if (handler) handler(structuredClone(payload));
        },
        io: { on(event, handler) { if (event === 'connection') serverConnectHandler = handler; } },
        fs,
        path,
        HISTORY_ROOT_DIR: historyDirectory,
        getUserHistoryDir: uid => path.join(historyDirectory, uid),
        CHAT_BUFFER_LIMIT: 300,
        shuttingDown: false
    };

    vm.createContext(serverContext);
    vm.runInContext(serverSource.slice(serverSource.indexOf('function safeLegacyHistoryFileName('), serverSource.indexOf('function legacyHistoryFileToOrders(')), serverContext);
    vm.runInContext(serverSource.slice(serverSource.indexOf('function createEmptyLiveRuntime('), serverSource.indexOf('if (fs.existsSync(CONFIG_FILE))')), serverContext);
    vm.runInContext(serverSource.slice(serverSource.indexOf('function sanitizeConfirmedOrders('), serverSource.indexOf('function initPrinter(')), serverContext);
    vm.runInContext(serverSource.slice(serverSource.indexOf('function removeVietnameseTones('), serverSource.indexOf('function escapeCsvValue(')), serverContext);
    serverContext.getLiveRuntime = uid => {
        if (!runtimeByUser.has(uid)) runtimeByUser.set(uid, serverContext.createEmptyLiveRuntime(uid));
        return runtimeByUser.get(uid);
    };
    vm.runInContext(serverSource.slice(serverSource.indexOf("io.on('connection'"), serverSource.indexOf('const PORT =')), serverContext);

    const serverSocketHandlers = new Map();
    const fakeServerSocket = {
        id: 'sock_1',
        request: { session: { user: { uid: 'shop_uid' } } },
        join() {},
        disconnect() {},
        on(event, handler) { serverSocketHandlers.set(event, handler); },
        emit(event, payload) {
            const handler = clientHandlers.get(event);
            if (handler) handler(structuredClone(payload));
        }
    };

    // Build client Dashboard VM context
    const dom = createMiniDom();
    const sessionStore = new Map();
    const localStore = new Map();
    let confirmDialogAnswer = true;
    let promptAnswer = '150000';
    const renderedCardsByUser = new Map();

    const clientSocket = {
        connected: true,
        on(event, handler) { clientHandlers.set(event, handler); },
        once(event, handler) { clientHandlers.set(event, handler); },
        emit(event, payload, ack) {
            const fn = serverSocketHandlers.get(event);
            if (fn) return fn(payload, ack);
        },
        timeout() {
            return {
                emit(event, payload, callback) {
                    const fn = serverSocketHandlers.get(event);
                    if (!fn) return;
                    Promise.resolve(fn(payload, result => {
                        if (callback) callback(null, result);
                    })).catch(err => {
                        if (callback) callback(err);
                    });
                }
            };
        }
    };

    const clientContext = {
        Intl,
        Date,
        Promise,
        Object,
        Array,
        Number,
        String,
        Boolean,
        JSON,
        Math,
        RegExp,
        Set,
        Map,
        Error,
        Uint8Array,
        crypto,
        CSS: { escape: str => String(str).replace(/([^a-zA-Z0-9_-])/g, '\\$1') },
        console: { log() {}, error() {}, warn() {} },
        setTimeout: unrefTimeout,
        clearTimeout,
        ChatConfirm,
        selectedOrderUsernames: new Set(),
        document: dom.document,
        chatFeed: dom.chatFeed,
        statusMsg: dom.statusMsg,
        btnConnect: dom.btnConnect,
        tiktokIdInput: dom.tiktokIdInput,
        pageLiveStatus: dom.pageLiveStatus,
        socket: clientSocket,
        sessionStorage: {
            getItem: k => sessionStore.get(k) || null,
            setItem: (k, v) => sessionStore.set(k, String(v)),
            removeItem: k => sessionStore.delete(k)
        },
        localStorage: {
            getItem: k => localStore.get(k) || null,
            setItem: (k, v) => localStore.set(k, String(v)),
            removeItem: k => localStore.delete(k)
        },
        confirm: () => confirmDialogAnswer,
        prompt: () => promptAnswer,
        alert() {},
        showLiveToast() {},
        updateLiveKpiCounters() {},
        updateManualKpiCounters() {},
        updateLiveOrdersToggleLabel() {},
        calculateKpis() {},
        scheduleOverviewRefresh() {},
        currentLang: 'vi',
        currentView: 'live',
        currentUserUid: 'shop_uid',
        loadedHistoryName: '',
        activeLoadedSessionId: null,
        activeBroadcasterId: '',
        pendingLiveConnectIntent: false,
        kpiComments: 0,
        seenChatMsgIds: new Set(),
        confirmedMsgIds: new Set(),
        liveOrdersData: {},
        ordersData: {}
    };
    clientContext.window = clientContext;
    clientContext.globalThis = clientContext;
    vm.createContext(clientContext);

    const sliceDashboard = (start, end) => {
        const from = dashboardSource.indexOf(start);
        const to = dashboardSource.indexOf(end, from);
        assert.ok(from > -1 && to > from, `Missing dashboard slice anchor: ${start} -> ${end}`);
        return dashboardSource.slice(from, to);
    };

    vm.runInContext(sliceDashboard('        function formatMoney(', '        function setCustomerEditorBackgroundInert('), clientContext);
    vm.runInContext(sliceDashboard('        window.deleteCustomer =', '        window.addOrderItem ='), clientContext);
    vm.runInContext(sliceDashboard('        function buildItemRowHtml(', '        function patchLiveOrderCard('), clientContext);
    clientContext.patchLiveOrderCard = username => {
        const order = clientContext.liveOrdersData[username];
        if (!order) renderedCardsByUser.delete(username);
        else renderedCardsByUser.set(username, clientContext.buildOrderCardHtml(order));
    };
    clientContext.patchManualOrderCard = () => {};
    vm.runInContext(sliceDashboard('        function renderEmptyCommentState()', '        function setupMobileCommentPopover()'), clientContext);
    vm.runInContext(sliceDashboard("        socket.on('all-confirmed-orders'", '        function normalizeSessionOrdersArray('), clientContext);
    vm.runInContext(sliceDashboard('         function resetChatFeed(', '        function formatMoney('), clientContext);
    vm.runInContext(sliceDashboard('        window.reprintItem =', '        function printHistoryOrder('), clientContext);

    // Connect server socket after client handlers are registered
    serverConnectHandler(fakeServerSocket);

    return {
        store,
        dom,
        connectors,
        executedReceipts,
        renderedCardsByUser,
        clientContext,
        serverContext,
        serverSocketHandlers,
        setConfirmAnswer(val) { confirmDialogAnswer = val; },
        setPromptAnswer(val) { promptAnswer = val; },
        async flush() {
            await store.serialize('shop_uid', () => {});
            await new Promise(resolve => setTimeout(resolve, 15));
        }
    };
}

test('live simulation: confirming an order prints ONLY that comment and NEVER marks previous unrelated comments as printed', async t => {
    const sim = createFullSimulationHarness(t);

    // 1. Start live session
    sim.dom.tiktokIdInput.value = '@shop_thoi_trang';
    sim.dom.btnConnect.click();
    await sim.flush();

    assert.equal(sim.connectors.length, 1, 'TikTok live connector should be created');
    assert.equal(sim.dom.document.body.classList.contains('live-connected'), true, 'body.live-connected must be active when connected');
    const emptyEl = sim.dom.document.getElementById('chat-feed-empty');
    assert.ok(emptyEl, 'empty comment state should be rendered before comments arrive');
    assert.match(emptyEl.innerHTML, /Đã kết nối, đang chờ bình luận/, 'empty chat feed must reflect connected state');

    const connector = sim.connectors[0];

    // 2. Customer @minmin sends 2 unrelated comments, then 1 order comment, 1 unrelated question, 1 second order comment
    connector.emit('chat', { msgId: 'c1', uniqueId: 'minmin', nickname: 'MinMin', comment: 'Chào shop buổi tối nha' });
    connector.emit('chat', { msgId: 'c2', uniqueId: 'minmin', nickname: 'MinMin', comment: 'Mẫu áo trắng còn size M không ạ?' });
    connector.emit('chat', { msgId: 'c3', uniqueId: 'minmin', nickname: 'MinMin', comment: 'Chốt áo trắng size M 150k' });
    connector.emit('chat', { msgId: 'c4', uniqueId: 'minmin', nickname: 'MinMin', comment: 'Ship giờ hành chính giúp em nhé' });
    connector.emit('chat', { msgId: 'c5', uniqueId: 'minmin', nickname: 'MinMin', comment: 'Lấy thêm chân váy đen 220k' });
    connector.emit('chat', { msgId: 'c6', uniqueId: 'lananh', nickname: 'Lan Anh', comment: 'Chốt đầm hoa 300k' });

    const getRowState = msgId => {
        const row = sim.dom.chatFeed.querySelector(`.chat-row[data-msg-id="${msgId}"]`);
        assert.ok(row, `chat row ${msgId} must exist`);
        const confirmBtn = row.querySelector('button[data-source-message-id]');
        const reprintBtn = row.querySelector('[data-reprint-comment]');
        const legacyBadges = row.querySelectorAll('[data-printed-badge="1"]');
        return {
            row,
            confirmBtn,
            confirmText: confirmBtn?.textContent,
            confirmDisabled: Boolean(confirmBtn?.disabled),
            hasReprintBtn: Boolean(reprintBtn),
            reprintBtn,
            legacyBadgeCount: legacyBadges.length
        };
    };

    // Initially all 6 comments have enabled CHỐT buttons
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) {
        const state = getRowState(id);
        assert.equal(state.confirmText, 'CHỐT');
        assert.equal(state.confirmDisabled, false);
        assert.equal(state.hasReprintBtn, false);
    }

    // 3. Operator confirms c3 ("Chốt áo trắng size M 150k")
    getRowState('c3').confirmBtn.click();
    await sim.flush();

    assert.equal(sim.executedReceipts.length, 1, 'exactly 1 single-item thermal receipt must print');
    const firstBill = sim.executedReceipts[0].join('\n');
    assert.match(firstBill, /Chot ao trang size M 150k/);
    assert.match(firstBill, /150\.000 D/);
    assert.doesNotMatch(firstBill, /Chao shop|con size M khong|Ship gio hanh chinh|chan vay den/i, 'bill must NOT include previous or unrelated comments');

    // CRITICAL UI CHECK: c1, c2, c4, c5, c6 must remain untouched with active CHỐT buttons!
    for (const unrelatedId of ['c1', 'c2', 'c4', 'c5', 'c6']) {
        const st = getRowState(unrelatedId);
        assert.equal(st.confirmText, 'CHỐT', `comment ${unrelatedId} must NOT be marked printed`);
        assert.equal(st.confirmDisabled, false, `comment ${unrelatedId} button must stay enabled`);
        assert.equal(st.hasReprintBtn, false, `comment ${unrelatedId} must NOT get an IN LẠI button`);
        assert.equal(st.legacyBadgeCount, 0, `comment ${unrelatedId} must NOT get a legacy ĐÃ IN badge`);
    }

    // ONLY c3 is marked printed + has a single IN LẠI button
    const c3After = getRowState('c3');
    assert.equal(c3After.confirmText, '✔ ĐÃ IN');
    assert.equal(c3After.confirmDisabled, true);
    assert.equal(c3After.hasReprintBtn, true);
    assert.equal(c3After.legacyBadgeCount, 0, 'no duplicate legacy badge alongside unified button');

    // Order card HTML must reflect printed item and "In lại tổng"
    const cardHtml1 = sim.renderedCardsByUser.get('minmin') || '';
    assert.match(cardHtml1, /live-order-item live-order-comment-row is-printed/, 'order card item row must have .is-printed class');
    assert.match(cardHtml1, /In lại tổng/, 'order card total button must show "In lại tổng" once all items are printed');

    // 4. Operator confirms c5 ("Lấy thêm chân váy đen 220k")
    getRowState('c5').confirmBtn.click();
    await sim.flush();

    assert.equal(sim.executedReceipts.length, 2, 'second confirm prints 1 new receipt');
    const secondBill = sim.executedReceipts[1].join('\n');
    assert.match(secondBill, /Lay them chan vay den 220k/);
    assert.match(secondBill, /220\.000 D/);
    assert.doesNotMatch(secondBill, /Chot ao trang|150\.000|Chao shop/i, 'second bill must NOT reprint first item or unrelated comments');

    // Unrelated comments c1, c2, c4 STILL untouched!
    for (const unrelatedId of ['c1', 'c2', 'c4']) {
        assert.equal(getRowState(unrelatedId).confirmText, 'CHỐT');
        assert.equal(getRowState(unrelatedId).confirmDisabled, false);
    }
    assert.equal(getRowState('c3').confirmText, '✔ ĐÃ IN');
    assert.equal(getRowState('c5').confirmText, '✔ ĐÃ IN');

    // 5. Adding a manual item without sourceMessageId (e.g. via '+' button) must NOT taint c1, c2, c4
    // Test a manual order without sourceMessageId directly. The UI helper is
    // intentionally omitted here because this scenario targets the socket handler.
    await new Promise((resolve, reject) => sim.clientContext.socket.emit('confirm-item', {
        requestId: 'manual_extra_1',
        sessionId: sim.serverContext.getLiveRuntime('shop_uid').sessionId,
        segmentStartedAt: sim.serverContext.getLiveRuntime('shop_uid').sessionStartedAt,
        uniqueId: 'minmin',
        nickname: 'MinMin',
        comment: 'Hop qua tang kem',
        price: 30000
    }, result => result?.ok ? resolve() : reject(new Error(result?.error || 'confirm-item failed'))));
    await sim.flush();

    assert.equal(sim.executedReceipts.length, 3);
    for (const unrelatedId of ['c1', 'c2', 'c4']) {
        assert.equal(getRowState(unrelatedId).confirmText, 'CHỐT', `manual order without msgId must NOT mark ${unrelatedId} as printed`);
    }

    // 6. Clicking IN LẠI on c3 reprints ONLY c3 (single item), NOT the whole customer order
    sim.setConfirmAnswer(true);
    getRowState('c3').reprintBtn.click();
    await sim.flush();

    assert.equal(sim.executedReceipts.length, 4, 'reprint-item must execute thermal print');
    const reprintedSingle = sim.executedReceipts[3].join('\n');
    assert.match(reprintedSingle, /PHIEU DON HANG/);
    assert.match(reprintedSingle, /Chot ao trang size M 150k/);
    assert.doesNotMatch(reprintedSingle, /chan vay den|Hop qua tang kem/i, 'reprinting comment c3 must ONLY print c3');

    // 7. Clicking "In lại tổng" (reprintTotal sends object { username, isManual }) prints PHIEU TONG DON with ONLY confirmed items
    sim.clientContext.window.reprintTotal('minmin');
    await sim.flush();

    assert.equal(sim.executedReceipts.length, 5, 'reprint-total with object payload must print detailed bill');
    const totalBill = sim.executedReceipts[4].join('\n');
    assert.match(totalBill, /PHIEU TONG DON/);
    assert.match(totalBill, /Chot ao trang size M 150k/);
    assert.match(totalBill, /Lay them chan vay den 220k/);
    assert.match(totalBill, /Hop qua tang kem/);
    assert.match(totalBill, /So dong hang: 3/);
    assert.match(totalBill, /400\.000 D/);
    assert.doesNotMatch(totalBill, /Chao shop|con size M khong|Ship gio hanh chinh/i, 'detailed bill must NEVER include unconfirmed chat comments');

    // 8. Deleting item c5 unlocks ONLY c5 back to CHỐT while c3 stays ✔ ĐÃ IN
    const c5Item = sim.clientContext.liveOrdersData.minmin.items.find(i => i.sourceMessageId === 'c5');
    assert.ok(c5Item, 'c5 item exists in liveOrdersData');
    sim.clientContext.window.deleteItem('minmin', c5Item.id);
    await sim.flush();

    assert.equal(getRowState('c5').confirmText, 'CHỐT', 'deleted item comment row must revert to CHỐT');
    assert.equal(getRowState('c5').confirmDisabled, false);
    assert.equal(getRowState('c5').hasReprintBtn, false);
    assert.equal(getRowState('c3').confirmText, '✔ ĐÃ IN', 'remaining confirmed comment c3 must stay ✔ ĐÃ IN');
});

test('thermal printer queue serializes rapid-fire concurrent prints without mixing buffers', async () => {
    const delays = [45, 10, 25];
    const { printer, executedReceipts } = createMockThermalPrinter(idx => delays[idx] ?? 5);
    const receiptSource = serverSource.slice(
        serverSource.indexOf('function removeVietnameseTones('),
        serverSource.indexOf('function parsePrice(')
    );
    const context = {
        Intl,
        Date,
        Promise,
        printer,
        shopName: 'SHOP QUEUE',
        normalizeDisplayText: value => String(value ?? '').replace(/\s+/g, ' ').trim(),
        normalizeOrderCustomerName: (name, username) => String(name || `@${username}`),
        customerStore: { normalizeTikTokUsername: value => String(value || '').replace(/^@+/, '').toLowerCase() },
        liveSessionStore: { getLiveSessionById() { return null; } },
        emitToUser() {},
        console: { log() {}, error() {} }
    };
    vm.createContext(context);
    vm.runInContext(receiptSource, context);

    // Fire 3 rapid orders concurrently WITHOUT awaiting between them
    await Promise.all([
        context.printBill({ text: 'Don thu nhat AAAA', price: 111000, time: '20:01:00' }, { nickname: 'Khach 1', username: 'k1' }, 'u1'),
        context.printBill({ text: 'Don thu hai BBBB', price: 222000, time: '20:01:01' }, { nickname: 'Khach 2', username: 'k2' }, 'u1'),
        context.printDetailedBill({
            nickname: 'Khach 3',
            username: 'k3',
            items: [{ text: 'Don tong CCCC', price: 333000, time: '20:01:02' }]
        }, 'u1')
    ]);

    assert.equal(executedReceipts.length, 3, 'all 3 concurrent print jobs must execute');
    const [b1, b2, b3] = executedReceipts.map(lines => lines.join('\n'));

    assert.match(b1, /Don thu nhat AAAA/);
    assert.doesNotMatch(b1, /BBBB|CCCC/);

    assert.match(b2, /Don thu hai BBBB/);
    assert.doesNotMatch(b2, /AAAA|CCCC/);

    assert.match(b3, /PHIEU TONG DON/);
    assert.match(b3, /Don tong CCCC/);
    assert.doesNotMatch(b3, /AAAA|BBBB/);
});
