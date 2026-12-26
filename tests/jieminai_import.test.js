import test from 'node:test';
import assert from 'node:assert/strict';
import { loadShared, createMockD1, callApi } from './helpers.js';
import { onRequest } from '../functions/api.js';

const S = loadShared();
const ev = (o) => Object.assign({ id: 'x', title: '主日聚會', startAt: '2026-12-27T10:00', endAt: '2026-12-27T11:30', allDay: false, location: '會所', category: '主日聚會', description: '備註', dedupeKey: 'k1' }, o);

test('normalizes valid payload (zh-TW and en)', () => {
  const r = S.normalizeJieminaiEvents({ ok: true, events: [ev(), ev({ title: 'Sunday Meeting', dedupeKey: 'k2', startAt: '2026-12-28', allDay: true })] }, []);
  assert.equal(r.events.length, 2);
  assert.equal(r.events[0].date, '2026-12-27');
  assert.equal(r.events[0].startTime, '10:00');
  assert.equal(r.events[0].endTime, '11:30');
  assert.equal(r.events[0].theme, 'sky');
  assert.equal(r.events[1].title, 'Sunday Meeting');
  assert.equal(r.events[1].allDay, true);
  assert.equal(r.events[1].startTime, '');
  assert.equal(S.normalizeJieminaiEvents([ev()], []).events.length, 1);
});

test('dedupes by dedupeKey, by title+startAt, and within batch', () => {
  const byKey = S.normalizeJieminaiEvents([ev()], [{ dedupeKey: 'k1' }]);
  assert.equal(byKey.events.length, 0);
  assert.equal(byKey.duplicates[0].reason, 'dedupeKey');
  const byTitle = S.normalizeJieminaiEvents([ev({ dedupeKey: 'zz' })], [{ title: '主日 聚會', date: '2026-12-27', startTime: '10:00', allDay: false }]);
  assert.equal(byTitle.events.length, 0);
  assert.equal(byTitle.duplicates[0].reason, 'title-date');
  const batch = S.normalizeJieminaiEvents([ev(), ev()], []);
  assert.equal(batch.events.length, 1);
  assert.equal(batch.duplicates.length, 1);
});

test('handles malformed and empty payloads safely', () => {
  for (const p of [null, undefined, 42, '{bad', {}, { ok: false }, { events: 'x' }]) {
    const r = S.normalizeJieminaiEvents(p, null);
    assert.equal(r.events.length, 0);
    assert.ok(r.error);
  }
  assert.equal(S.normalizeJieminaiEvents([], []).events.length, 0);
  const r = S.normalizeJieminaiEvents([null, 5, ev({ title: '' }), ev({ startAt: 'nope' }), ev({ dedupeKey: 'ok' })], []);
  assert.equal(r.events.length, 1);
  assert.equal(r.invalid.length, 4);
});

test('strips private Google Docs URLs', () => {
  const r = S.normalizeJieminaiEvents([ev({
    title: '聚會 https://docs.google.com/document/d/SECRET/edit',
    description: '資料 https://docs.google.com/document/d/SECRET/edit 與 drive.google.com/file/d/ABC',
    location: 'https://docs.google.com/spreadsheets/d/S'
  })], []);
  assert.equal(r.events.length, 1);
  assert.ok(!/google\.com|SECRET/.test(JSON.stringify(r.events)));
});

test('rejects bad types, ok:false, encoded docs URLs and leaking dedupeKey', () => {
  assert.equal(S.normalizeJieminaiEvents({ ok: false, events: [ev()] }, []).error, 'not-ok');
  const r = S.normalizeJieminaiEvents([ev({ title: 5 }), ev({ startAt: 20261227 }), ev({ endAt: {} }),
    ev({ title: 'A https%3A%2F%2Fdocs.google.com%2Fdocument%2Fd%2FSECRET', dedupeKey: 'https://docs.google.com/document/d/SECRET/edit' })], []);
  assert.equal(r.events.length, 1);
  assert.equal(r.invalid.length, 3);
  assert.ok(!/google\.com|SECRET|%2F/i.test(JSON.stringify(r.events)));
  assert.match(r.events[0].dedupeKey, /^j[0-9a-f]{24}$/);
});

async function loginAs(env, uid, name) {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ sub: uid, name }), { status: 200, headers: { 'content-type': 'application/json' } });
  try { return (await callApi(onRequest, { action: 'session', idToken: 'mock-' + uid }, env)).json.session; } finally { globalThis.fetch = orig; }
}

test('integration: persisted import, duplicate reimport, RSVP, Flex without docs URLs', async () => {
  const env = { DB: createMockD1(), LINE_CHANNEL_ID: '2012412693' };
  const ses = await loginAs(env, 'U_amy', 'Amy');
  const norm = S.normalizeJieminaiEvents([ev({ dedupeKey: 'dk1', description: 'x https://docs.google.com/document/d/SECRET/edit' })], []);
  const imp = await callApi(onRequest, { action: 'createEvents', session: ses, events: norm.events }, env);
  assert.equal(imp.json.ok, true);
  assert.equal(imp.json.count, 1);
  const id = imp.json.eventIds[0];
  assert.equal(id, S.jmnEventId('U_amy', 'dk1'));

  // 重複匯入（含改名後同 dedupeKey、同標題＋時間不同 key）不新增
  const again = await callApi(onRequest, { action: 'createEvents', session: ses, events: norm.events }, env);
  assert.equal(again.json.count, 0);
  const renamed = await callApi(onRequest, { action: 'updateEvent', session: ses, eventId: id, event: { title: '改名了', date: '2026-12-27', startTime: '10:00', theme: 'sky' } }, env);
  assert.equal(renamed.json.ok, true);
  const third = await callApi(onRequest, { action: 'createEvents', session: ses, events: norm.events }, env);
  assert.equal(third.json.count, 0);
  const diffKey = await callApi(onRequest, { action: 'createEvents', session: ses, events: [Object.assign({}, norm.events[0], { title: '改名了', dedupeKey: 'other' })] }, env);
  assert.equal(diffKey.json.count, 0);
  const home = await callApi(onRequest, { action: 'home', session: ses }, env);
  assert.equal(home.json.events.length, 1);

  const rs = await callApi(onRequest, { action: 'rsvp', session: ses, eventId: id, status: 'maybe', guests: 0, note: '' }, env);
  assert.equal(rs.json.ok, true);
  const st = await callApi(onRequest, { action: 'event', session: ses, eventId: id }, env);
  assert.ok(!/google\.com|SECRET/.test(JSON.stringify(st.json)));
  const flex = JSON.stringify(S.buildInviteFlex(st.json.event, st.json.rsvps, { liffId: '1-abc', origin: 'https://x.test' }));
  assert.ok(flex.length > 50);
  assert.ok(!/docs\.google\.com|SECRET/.test(flex));
});

test('jmnEventId is deterministic per user and key', () => {
  assert.equal(S.jmnEventId('U1', 'k'), S.jmnEventId('U1', 'k'));
  assert.notEqual(S.jmnEventId('U1', 'k'), S.jmnEventId('U2', 'k'));
  assert.match(S.jmnEventId('U1', 'k'), /^j[0-9a-f]{24}$/);
});
