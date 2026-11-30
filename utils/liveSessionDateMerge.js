'use strict';
// Tách phiên live theo từng ngày để gộp. Hàm thuần: chỉ đọc/ghi trên bản sao
// phiên do server truyền vào, không chạm ổ đĩa.
const { calculateSessionSummary, rebuildSessionOrders } = require('./liveSessionProjection');

const dateFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
});

function formatDateKey(value) {
    const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
    if (!Number.isFinite(timestamp)) return '';
    const parts = dateFormatter.formatToParts(new Date(timestamp));
    const byType = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
    return `${byType.year}-${byType.month}-${byType.day}`;
}

function parsedTimestamp(value) {
    const timestamp = Date.parse(String(value || ''));
    return Number.isFinite(timestamp) ? timestamp : null;
}

// Cùng ngữ nghĩa với resolveOrderCapture trong server.js: đơn thiếu createdAt
// rơi về startedAt; timestamp bị kẹp trong [startedAt, endedAt].
function resolveOrderCapture({ createdAt, sessionStartedAt, sessionEndedAt } = {}) {
    let timestamp = parsedTimestamp(createdAt);
    const startedAt = parsedTimestamp(sessionStartedAt);
    const endedAt = parsedTimestamp(sessionEndedAt);

    if (timestamp === null) timestamp = startedAt;
    if (timestamp === null) return { date: '', timestamp: NaN, dateKnown: false };

    if (startedAt !== null && timestamp < startedAt) timestamp = startedAt;
    if (endedAt !== null && (startedAt === null || endedAt >= startedAt) && timestamp > endedAt) timestamp = endedAt;

    return { date: formatDateKey(new Date(timestamp)), timestamp, dateKnown: true };
}

function captureForOrder(session, order) {
    if (session && session.type === 'merged_session') {
        return resolveOrderCapture({ createdAt: order?.createdAt });
    }
    return resolveOrderCapture({
        createdAt: order?.createdAt,
        sessionStartedAt: session?.startedAt,
        sessionEndedAt: session?.endedAt
    });
}

function isKnownDateKey(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

// Trả { days:[{date, orders, revenue}], hasUnknownDate, unknownOrders, unknownRevenue }.
function buildSessionDays(session) {
    const byDate = new Map();
    let unknownOrders = 0;
    let unknownRevenue = 0;
    (session?.orders || []).forEach(order => {
        const capture = captureForOrder(session, order);
        if (!capture.dateKnown) {
            unknownOrders += 1;
            unknownRevenue += Number(order.total ?? order.price ?? 0);
            return;
        }
        const day = byDate.get(capture.date) || { date: capture.date, orders: 0, revenue: 0 };
        day.orders += 1;
        day.revenue += Number(order.total ?? order.price ?? 0);
        byDate.set(capture.date, day);
    });
    const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    return { days, hasUnknownDate: unknownOrders > 0, unknownOrders, unknownRevenue };
}

function normalizeDates(dates) {
    const set = new Set();
    (Array.isArray(dates) ? dates : []).forEach(date => {
        const key = String(date || '');
        if (isKnownDateKey(key)) set.add(key);
    });
    return set;
}

// Khoá ổn định cho một "đợt live" (segment): dùng id của segment, thiếu id thì
// theo vị trí. GET và lúc tách dùng cùng quy tắc nên khớp nhau.
function runKey(segment, index) {
    return String(segment?.id || '') || `seg:${index}`;
}

function segmentWindow(segment, session) {
    return {
        startedAt: segment?.startedAt || session?.startedAt,
        endedAt: segment?.endedAt || segment?.closedBySessionAt || null
    };
}

// Lấy toàn bộ đơn khi gộp cả phiên, vẫn stamp `createdAt` theo ngày nguồn đã
// resolve+kẹp để đơn thiếu/ngoài cửa sổ `createdAt` không đổi ngày ở phiên gộp.
function takeAllSessionOrders(session) {
    return (session?.orders || []).map(order => {
        const capture = captureForOrder(session, order);
        if (!capture.dateKnown) return { ...order };
        return { ...order, createdAt: new Date(capture.timestamp).toISOString() };
    });
}

function normalizeMergeSelections(body) {
    const rawSelections = Array.isArray(body?.selections) ? body.selections : [];
    const sessionIds = Array.isArray(body?.sessionIds) ? body.sessionIds : [];
    const byId = new Map();
    const addSelection = (sessionId, raw = {}) => {
        const rawDates = Array.isArray(raw.dates) ? raw.dates : [];
        const rawRuns = Array.isArray(raw.runs) ? raw.runs : [];
        const existing = byId.get(sessionId) || { sessionId, whole: false, dates: new Set(), runs: new Map() };
        if (rawDates.length === 0 && rawRuns.length === 0) existing.whole = true;
        rawDates.forEach(date => existing.dates.add(String(date || '')));
        rawRuns.forEach(run => {
            const id = typeof run === 'string' ? run : String(run?.id || '');
            if (!id) {
                const error = new Error('Đợt live đã chọn không hợp lệ');
                error.status = 400;
                throw error;
            }
            const dates = typeof run === 'string' ? [] : (Array.isArray(run.dates) ? run.dates : []);
            const current = existing.runs.get(id);
            const merged = current && !current.whole ? new Set(current.dates) : (current ? null : new Set());
            if (merged !== null && dates.length > 0) dates.forEach(date => merged.add(String(date || '')));
            existing.runs.set(id, { whole: merged === null || dates.length === 0, dates: merged === null ? new Set() : merged });
        });
        byId.set(sessionId, existing);
    };

    rawSelections.forEach(raw => {
        const sessionId = typeof raw?.sessionId === 'string' ? raw.sessionId : '';
        addSelection(sessionId, raw || {});
    });

    // Mixed payloads can contain whole sessions plus date/run selections.
    // Keep the old sessionIds-only path intact for legacy callers.
    if (rawSelections.length > 0) {
        sessionIds.forEach(sessionId => {
            if (typeof sessionId === 'string' && sessionId) addSelection(sessionId);
        });
    }

    const selections = [...byId.values()].map(item => ({
        sessionId: item.sessionId,
        dates: item.whole ? [] : [...item.dates],
        runs: item.whole ? [] : [...item.runs.entries()].map(([id, run]) => ({ id, dates: run.whole ? [] : [...run.dates] }))
    }));
    return { selections, sessionIds };
}

// Giữ lại đơn của ngày được chọn vào `taken`, phần còn lại ở lại phiên nguồn.
// `session` là bản sao sẽ bị sửa: live_session lọc trong segments + rebuild,
// merged_session lọc thẳng orders (segments rỗng nên không rebuild).
// Đơn đã tách được stamp `createdAt` theo timestamp đã kẹp của ngày nguồn để
// phiên gộp (không kẹp) không đổi ngày khi hiển thị.
function splitSessionByDates(session, dates) {
    const wanted = normalizeDates(dates);
    const taken = [];
    if (!session || wanted.size === 0) return { taken, takenCount: 0, remain: session?.orders || [], remainCount: (session?.orders || []).length };

    const takeOrder = order => {
        const capture = captureForOrder(session, order);
        if (!capture.dateKnown || !wanted.has(capture.date)) return false;
        taken.push({ ...order, createdAt: new Date(capture.timestamp).toISOString() });
        return true;
    };

    if (session.type === 'merged_session' || !Array.isArray(session.segments) || session.segments.length === 0) {
        session.orders = (session.orders || []).filter(order => !takeOrder(order));
        session.summary = calculateSessionSummary(session.orders);
    } else {
        session.segments.forEach(segment => {
            segment.orders = (segment.orders || []).filter(order => !takeOrder(order));
            segment.summary = calculateSessionSummary(segment.orders);
        });
        session.orders = rebuildSessionOrders(session);
        session.summary = calculateSessionSummary(session.orders);
    }

    return { taken, takenCount: taken.length, remain: session.orders || [], remainCount: (session.orders || []).length };
}

// Trả danh sách đợt live của phiên (rỗng với merged_session / phiên không có
// segment): id ổn định, giờ bắt đầu–kết thúc, tổng đơn/số lượng/tiền và các
// ngày trong đợt (để UI mở 3 cấp phiên → đợt → ngày).
function buildSessionRuns(session) {
    if (!session || session.type === 'merged_session' || !Array.isArray(session.segments) || session.segments.length === 0) return [];
    return session.segments.map((segment, index) => {
        const window = segmentWindow(segment, session);
        const byDate = new Map();
        let totalOrders = 0;
        let totalQuantity = 0;
        let totalRevenue = 0;
        (segment?.orders || []).forEach(order => {
            const amount = Number(order.total ?? order.price ?? 0);
            totalOrders += 1;
            totalQuantity += Number(order.quantity || 1);
            totalRevenue += amount;
            const capture = resolveOrderCapture({
                createdAt: order?.createdAt,
                sessionStartedAt: window.startedAt,
                sessionEndedAt: window.endedAt
            });
            if (!capture.dateKnown) return;
            const day = byDate.get(capture.date) || { date: capture.date, orders: 0, revenue: 0 };
            day.orders += 1;
            day.revenue += amount;
            byDate.set(capture.date, day);
        });
        return {
            id: runKey(segment, index),
            index,
            startedAt: window.startedAt || '',
            endedAt: window.endedAt || '',
            totalOrders,
            totalQuantity,
            totalRevenue,
            days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
        };
    });
}

// Lấy đơn của từng đợt live được chọn vào `taken`, phần còn lại ở lại phiên.
// `runs` là [{ id, dates }]: dates rỗng = lấy cả đợt, có dates = chỉ các ngày đó
// trong đợt. Không đụng segment không được chọn.
function splitSessionByRuns(session, runs) {
    const taken = [];
    const empty = { taken, takenCount: 0, remain: session?.orders || [], remainCount: (session?.orders || []).length };
    if (!session || session.type === 'merged_session' || !Array.isArray(session.segments) || session.segments.length === 0) return empty;

    // gom trùng run id: đợt nào có entry dates rỗng thì thành lấy cả đợt.
    const selections = new Map();
    (Array.isArray(runs) ? runs : []).forEach(run => {
        const id = typeof run === 'string' ? String(run) : String(run?.id || '');
        if (!id) return;
        const dates = typeof run === 'string' ? new Set() : normalizeDates(run?.dates);
        const existing = selections.get(id);
        if (!existing || (existing.size > 0 && dates.size === 0)) {
            selections.set(id, dates);
        } else if (existing.size > 0 && dates.size > 0) {
            dates.forEach(date => existing.add(date));
        }
    });
    if (selections.size === 0) return empty;

    session.segments.forEach((segment, index) => {
        const wantedDates = selections.get(runKey(segment, index));
        if (!wantedDates) return;
        const window = segmentWindow(segment, session);
        segment.orders = (segment.orders || []).filter(order => {
            const capture = resolveOrderCapture({
                createdAt: order?.createdAt,
                sessionStartedAt: window.startedAt,
                sessionEndedAt: window.endedAt
            });
            if (wantedDates.size > 0 && (!capture.dateKnown || !wantedDates.has(capture.date))) return true;
            taken.push(capture.dateKnown ? { ...order, createdAt: new Date(capture.timestamp).toISOString() } : { ...order });
            return false;
        });
        segment.summary = calculateSessionSummary(segment.orders);
    });
    session.orders = rebuildSessionOrders(session);
    session.summary = calculateSessionSummary(session.orders);

    return { taken, takenCount: taken.length, remain: session.orders || [], remainCount: (session.orders || []).length };
}

module.exports = { formatDateKey, resolveOrderCapture, buildSessionDays, buildSessionRuns, splitSessionByDates, splitSessionByRuns, captureForOrder, takeAllSessionOrders, normalizeMergeSelections };
