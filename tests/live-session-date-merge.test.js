'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    buildSessionDays,
    buildSessionRuns,
    splitSessionByDates,
    splitSessionByRuns,
    resolveOrderCapture,
    formatDateKey,
    takeAllSessionOrders,
    normalizeMergeSelections
} = require('../utils/liveSessionDateMerge');

const TZ = '+07:00';
const at = (day, hour = 12) => `2026-11-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00${TZ}`;
let seq = 0;
function order(day, total = 100000, extra = {}) {
    seq += 1;
    return {
        id: `o${seq}`,
        customerUsername: `buyer${seq}`,
        productName: 'Áo',
        quantity: 1,
        price: total,
        total,
        time: '12:00',
        createdAt: at(day),
        ...extra
    };
}

function multiDaySession() {
    const session = {
        id: 'session_multi',
        type: 'live_session',
        startedAt: at(11, 8),
        endedAt: at(27, 22),
        orders: [],
        segments: []
    };
    const segments = [
        { id: 's1', startedAt: at(11, 8), endedAt: at(14, 22), orders: [order(11), order(11), order(14)] },
        { id: 's2', startedAt: at(16, 9), endedAt: at(17, 22), orders: [order(16), order(17)] },
        { id: 's3', startedAt: at(23, 9), endedAt: at(27, 22), orders: [order(23), order(23), order(24), order(26), order(27)] }
    ];
    session.segments = segments;
    session.orders = segments.flatMap(segment => segment.orders);
    return session;
}

test('mixed whole-session and detailed selections are merged without duplicates', () => {
    const normalized = normalizeMergeSelections({
        sessionIds: ['B', 'B'],
        selections: [
            { sessionId: 'A', dates: ['2026-11-11'], runs: [] },
            { sessionId: 'C', dates: [], runs: [{ id: 'run-1', dates: [] }] }
        ]
    });
    assert.deepEqual(normalized.selections, [
        { sessionId: 'A', dates: ['2026-11-11'], runs: [] },
        { sessionId: 'C', dates: [], runs: [{ id: 'run-1', dates: [] }] },
        { sessionId: 'B', dates: [], runs: [] }
    ]);
    assert.deepEqual(normalized.sessionIds, ['B', 'B']);
});

test('whole-session selection takes priority over a date and a run for the same session', () => {
    const normalized = normalizeMergeSelections({
        selections: [
            { sessionId: 'A', dates: ['2026-11-11'], runs: [] },
            { sessionId: 'A', dates: [], runs: [{ id: 'run-1', dates: [] }] },
            { sessionId: 'A', dates: [], runs: [] }
        ]
    });
    assert.deepEqual(normalized.selections, [{ sessionId: 'A', dates: [], runs: [] }]);
});

test('an invalid selected run is rejected instead of becoming a whole-session selection', () => {
    assert.throws(
        () => normalizeMergeSelections({ selections: [{ sessionId: 'A', dates: [], runs: [{ id: '' }] }] }),
        error => error.status === 400
    );
});

test('legacy sessionIds-only requests stay on the backward-compatible path', () => {
    const normalized = normalizeMergeSelections({ sessionIds: ['A', 'B'] });
    assert.deepEqual(normalized, { selections: [], sessionIds: ['A', 'B'] });
});

test('buildSessionDays groups orders by Vietnam calendar day', () => {
    const session = multiDaySession();
    const { days, hasUnknownDate } = buildSessionDays(session);
    assert.equal(hasUnknownDate, false);
    assert.deepEqual(days.map(day => day.date), ['2026-11-11', '2026-11-14', '2026-11-16', '2026-11-17', '2026-11-23', '2026-11-24', '2026-11-26', '2026-11-27']);
    const day23 = days.find(day => day.date === '2026-11-23');
    assert.equal(day23.orders, 2);
    assert.equal(day23.revenue, 200000);
});

test('a timestamp just after UTC midnight belongs to the next Vietnam day', () => {
    assert.equal(formatDateKey('2026-11-23T18:30:00Z'), '2026-11-24');
});

test('splitSessionByDates moves only the chosen days and keeps totals balanced', () => {
    const before = multiDaySession();
    const totalBefore = before.segments.flatMap(s => s.orders).reduce((sum, o) => sum + o.total, 0);

    const split = splitSessionByDates(before, ['2026-11-23', '2026-11-24']);
    assert.equal(split.takenCount, 3);
    assert.equal(split.remainCount, 7);

    const remainRevenue = split.remain.reduce((sum, o) => sum + o.total, 0);
    const takenRevenue = split.taken.reduce((sum, o) => sum + o.total, 0);
    assert.equal(takenRevenue + remainRevenue, totalBefore);

    const remainDays = new Set(split.remain.map(o => formatDateKey(o.createdAt)));
    assert.deepEqual([...remainDays].sort(), ['2026-11-11', '2026-11-14', '2026-11-16', '2026-11-17', '2026-11-26', '2026-11-27']);

    // Taken orders stay on the day the user picked.
    for (const o of split.taken) {
        assert.ok(['2026-11-23', '2026-11-24'].includes(formatDateKey(o.createdAt)));
    }

    // Live sessions keep their segments, recompute summaries and rebuild session.orders.
    assert.equal(before.segments.length, 3);
    assert.deepEqual(before.orders.map(o => o.id).sort(), split.remain.map(o => o.id).sort());
    assert.equal(before.summary.totalOrders, 7);
    before.segments.forEach(segment => {
        assert.equal(segment.summary.totalOrders, segment.orders.length);
    });
});

test('merged_session filters orders directly without rebuilding empty segments', () => {
    const session = {
        id: 'session_merged',
        type: 'merged_session',
        startedAt: at(1),
        endedAt: at(1),
        orders: [order(11), order(23), order(24)]
    };
    const split = splitSessionByDates(session, ['2026-11-24']);
    assert.equal(split.takenCount, 1);
    assert.equal(session.orders.length, 2);
    assert.equal(session.summary.totalOrders, 2);
    assert.equal(session.segments, undefined);
});

test('missing or out-of-range createdAt is clamped to the source session window', () => {
    const session = {
        id: 'session_clamp',
        type: 'live_session',
        startedAt: at(20, 8),
        endedAt: at(20, 18),
        orders: [
            order(19, 150000),
            { id: 'no-created', customerUsername: 'b', productName: 'P', quantity: 1, price: 50000, total: 50000, time: '09:00' }
        ]
    };
    const split = splitSessionByDates(session, ['2026-11-20']);
    assert.equal(split.takenCount, 2);
    for (const o of split.taken) {
        assert.equal(formatDateKey(o.createdAt), '2026-11-20');
    }
});

test('orders with no usable date stay unknown and cannot be split by date', () => {
    const session = {
        id: 'session_unknown',
        type: 'live_session',
        orders: [{ id: 'u1', customerUsername: 'x', productName: 'P', quantity: 1, price: 10000, total: 10000 }]
    };
    const info = buildSessionDays(session);
    assert.equal(info.hasUnknownDate, true);
    assert.deepEqual(info.days, []);
    const split = splitSessionByDates(session, ['2026-11-20']);
    assert.equal(split.takenCount, 0);
    assert.equal(session.orders.length, 1);
});

test('whole-session merge stamps createdAt so orders without createdAt keep the source day', () => {
    const session = {
        id: 'session_whole',
        type: 'live_session',
        startedAt: at(20, 8),
        endedAt: at(20, 18),
        orders: [
            order(19, 150000),
            { id: 'no-created', customerUsername: 'b', productName: 'P', quantity: 1, price: 50000, total: 50000, time: '09:00' }
        ]
    };
    const taken = takeAllSessionOrders(session);
    assert.equal(taken.length, 2);
    for (const o of taken) {
        assert.equal(formatDateKey(o.createdAt), '2026-11-20');
    }
    // Source orders are untouched.
    assert.equal(session.orders.length, 2);
    assert.equal(session.orders[1].createdAt, undefined);
});

test('resolveOrderCapture clamps timestamps into the session window', () => {
    const outOfRange = resolveOrderCapture({ createdAt: at(19, 20), sessionStartedAt: at(20, 8), sessionEndedAt: at(20, 18) });
    assert.equal(outOfRange.date, '2026-11-20');
    const missing = resolveOrderCapture({ sessionStartedAt: at(20, 8) });
    assert.equal(missing.date, '2026-11-20');
    const unknown = resolveOrderCapture({});
    assert.equal(unknown.dateKnown, false);
});

// Hai đợt live cùng ngày 11/11 để chắc rằng chọn Đợt 1 không lôi đơn Đợt 2.
function twoRunsSameDay() {
    const run1 = { id: 'run-1', startedAt: at(11, 2), endedAt: at(11, 5), orders: [order(11, 120000), order(11, 80000), order(11, 100000)] };
    const run2 = { id: 'run-2', startedAt: at(11, 19), endedAt: at(11, 22), orders: [order(11, 50000), order(11, 70000)] };
    const session = {
        id: 'session_two_runs',
        type: 'live_session',
        startedAt: at(11, 2),
        endedAt: at(11, 22),
        segments: [run1, run2],
        orders: [...run1.orders, ...run2.orders]
    };
    session.summary = { totalOrders: 5, totalQuantity: 5, totalRevenue: 420000 };
    return session;
}

test('buildSessionRuns reports each run with its window and totals', () => {
    const runs = buildSessionRuns(twoRunsSameDay());
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map(run => run.id), ['run-1', 'run-2']);
    assert.equal(runs[0].startedAt, at(11, 2));
    assert.equal(runs[0].endedAt, at(11, 5));
    assert.equal(runs[0].totalOrders, 3);
    assert.equal(runs[0].totalRevenue, 300000);
    assert.deepEqual(runs[0].days.map(day => day.date), ['2026-11-11']);
    assert.equal(runs[1].totalOrders, 2);
    assert.equal(runs[1].totalRevenue, 120000);
    // merged_session không có đợt.
    assert.deepEqual(buildSessionRuns({ id: 'm', type: 'merged_session', orders: [order(11)] }), []);
});

test('splitSessionByRuns takes only the chosen run when two runs share a day', () => {
    const session = twoRunsSameDay();
    const split = splitSessionByRuns(session, [{ id: 'run-1', dates: [] }]);
    assert.equal(split.takenCount, 3);
    assert.equal(split.remainCount, 2);
    assert.equal(split.taken.reduce((sum, o) => sum + o.total, 0), 300000);
    assert.equal(split.remain.reduce((sum, o) => sum + o.total, 0), 120000);
    // Đợt 2 còn nguyên, đợt 1 rỗng.
    assert.equal(session.segments[0].orders.length, 0);
    assert.equal(session.segments[1].orders.length, 2);
    assert.equal(session.summary.totalOrders, 2);
    assert.equal(session.summary.totalRevenue, 120000);
    // Đơn đã tách vẫn ở đúng ngày nguồn.
    for (const orderTaken of split.taken) {
        assert.equal(formatDateKey(orderTaken.createdAt), '2026-11-11');
    }
});

test('splitSessionByRuns with dates keeps only those days inside the run', () => {
    const run = {
        id: 'run-cross',
        startedAt: at(23, 22),
        endedAt: at(24, 2),
        orders: [order(23, 10000), order(24, 20000), order(24, 30000)]
    };
    const session = {
        id: 'session_cross',
        type: 'live_session',
        startedAt: at(23, 22),
        endedAt: at(24, 2),
        segments: [run],
        orders: [...run.orders]
    };
    const split = splitSessionByRuns(session, [{ id: 'run-cross', dates: ['2026-11-24'] }]);
    assert.equal(split.takenCount, 2);
    assert.equal(split.taken.reduce((sum, o) => sum + o.total, 0), 50000);
    assert.equal(session.segments[0].orders.length, 1);
    assert.equal(session.summary.totalOrders, 1);
});

test('splitSessionByRuns is a no-op for merged sessions and unknown run ids', () => {
    const merged = { id: 'm', type: 'merged_session', orders: [order(11)] };
    assert.equal(splitSessionByRuns(merged, [{ id: 'run-1', dates: [] }]).takenCount, 0);
    const session = twoRunsSameDay();
    assert.equal(splitSessionByRuns(session, [{ id: 'khong-co', dates: [] }]).takenCount, 0);
    assert.equal(session.orders.length, 5);
});
