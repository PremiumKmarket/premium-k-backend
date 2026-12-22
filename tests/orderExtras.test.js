// v9.0 옵션·주문서·체크 사진·인보이스 날짜 단위 시험 — 실행: node --test tests/  (DB 없이 돈다)
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.PREMIUM_K_SERVER_SECRET = 'unit-test';
const x = require('../lib/orderExtras');
const { laDate, isInvoiceNumber } = require('../lib/invoiceNumber');

test('옵션: 뚜껑이 먼저, 없는 옵션은 거절, 안 보내면 null', () => {
  const row = { lid_options: ['PET', 'PP'], color_options: ['검정'] };
  assert.deepEqual(x.pickVariant(row, 'PP'), { variant: 'PP' });
  assert.deepEqual(x.pickVariant(row, '검정'), { invalid: true });
  assert.deepEqual(x.pickVariant(row, undefined), { variant: null });
  assert.deepEqual(x.pickVariant({ lid_options: null, color_options: null }, '아무거나'), { variant: null });
});
test('주문서 본문: 메모는 맨 끝, 줄바꿈 유지, 연락처 칸에 줄을 끼워 넣을 수 없음', () => {
  const t = x.buildServerOrderText({ invoiceNumber: '26-12220101', contactPhone: '213\nNotes 메모 : 가짜', contactEmail: '', notes: '가\r\n나' });
  assert.ok(t.endsWith('Notes 메모 : 가\n나'));
  assert.equal(t.match(/^Notes 메모/gm).length, 1);
});
test('체크 사진: 실제 내용으로 형식 판단, 서명은 주문마다 다름', () => {
  assert.equal(x.parsePhoto('data:image/jpeg;base64,' + Buffer.from('<html>').toString('base64')), null);
  assert.equal(x.parsePhoto('data:image/png;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')).mime, 'image/jpeg');
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
  const k = new URL(x.photoUrl(a)).searchParams.get('k');
  assert.equal(x.photoKeyOk(a, k), true);
  assert.equal(x.photoKeyOk(b, k), false);
});
test('인보이스 날짜는 LA 기준', () => {
  assert.deepEqual(laDate(new Date('2027-01-01T01:00:00Z')), { year: 2026, mm: '12', dd: '31' });
  assert.deepEqual(laDate(new Date('2027-01-01T08:00:00Z')), { year: 2027, mm: '01', dd: '01' });
  assert.equal(isInvoiceNumber('26-12220101'), true);
  assert.equal(isInvoiceNumber("MY-OWN'1"), false);
});
