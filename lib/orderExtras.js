// lib/orderExtras.js — v9.0 주문에 딸린 정보: 뚜껑·색상 옵션, 메모·연락처, 체크 사진
const crypto = require('crypto');

const API_BASE = () => (process.env.PUBLIC_API_BASE || 'https://premium-k-backend.vercel.app/api').replace(/\/+$/, '');

// ── 옵션(뚜껑·색상) ──
function asList(v) {
  let a = v;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = []; } }
  return Array.isArray(a) ? a.map((x) => String(x)).filter(Boolean) : [];
}
// 화면과 같은 규칙: 뚜껑 옵션이 있으면 뚜껑, 없으면 색상
function optionsOf(row) {
  const lid = asList(row.lid_options);
  return lid.length ? lid : asList(row.color_options);
}
// 반환 { variant } 또는 { invalid:true }.
//  · 옵션 없는 상품이면 무엇을 보내도 무시. 옵션을 안 보낸 주문(예전 화면이 열려 있던 경우)은 막지 않고 null.
function pickVariant(row, raw) {
  const options = optionsOf(row);
  if (!options.length) return { variant: null };
  if (raw === undefined || raw === null || raw === '') return { variant: null };
  const hit = options.find((o) => o === String(raw));
  return hit ? { variant: hit } : { invalid: true };
}
const withVariant = (name, variant) => (name && variant ? `${name} [${variant}]` : name);

// ── 메모·연락처 → ERP로 보내는 주문서 본문 ──
const oneLine = (v, max) => String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const multiLine = (v, max) => String(v === undefined || v === null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);

// 주문을 저장하는 순간 서버가 만드는 짧은 주문서. 이 글이 ERP로 가고, 고객 화면이 전체 영수증을 만들면 주문 사이트 쪽 글만 그것으로 바뀐다.
// ERP 화면은 "Check photo 체크 사진 :" 줄과 "Notes 메모 :" 뒤의 글을 찾아 보여 주므로 두 이름을 바꾸지 말 것. 메모는 반드시 맨 끝.
function buildServerOrderText({ invoiceNumber, contactPhone, contactEmail, checkPhotoUrl, notes }) {
  return [
    `Invoice No. 인보이스 번호 : ${invoiceNumber || '—'}`,
    `Phone 연락처 : ${oneLine(contactPhone, 40) || '—'}`,
    `Email 이메일 : ${oneLine(contactEmail, 200) || '—'}`,
    checkPhotoUrl ? `Check photo 체크 사진 : ${checkPhotoUrl}` : null,
    `Notes 메모 : ${multiLine(notes, 2000) || '—'}`,
  ].filter(Boolean).join('\n');
}

// ── 체크 사진 ──
//  · 체크에는 계좌 정보가 있으므로 주소를 추측할 수 없게 서명을 붙이고, 90일이 지나면 열리지 않는다.
const PHOTO_MAX_BYTES = 3 * 1024 * 1024;
const PHOTO_DAYS = 90;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
// data:image/...;base64,... → { mime, data } 또는 null (형식은 보낸 이름이 아니라 실제 내용으로 판단)
function parsePhoto(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
  if (!m || m[1].length > Math.ceil(PHOTO_MAX_BYTES / 3) * 4 + 4) return null;
  const data = Buffer.from(m[1], 'base64');
  const mime = sniff(data);
  return mime && data.length <= PHOTO_MAX_BYTES ? { mime, data } : null;
}
// 사진 보관 표 — 없으면 처음 한 번만 만든다 (migrations/011_order_check_photos.sql 과 같은 내용. 새 표 하나뿐, 기존 표는 바꾸지 않음).
let photoTableReady = false;
async function ensurePhotoTable(db) {
  if (photoTableReady) return;
  if (!(await db.query(`SELECT to_regclass('order_check_photos') AS t`)).rows[0].t) {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '3s'`);
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('order_check_photos'))`);
      await client.query(`CREATE TABLE IF NOT EXISTS order_check_photos (
        order_id    UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
        mime        VARCHAR(20) NOT NULL,
        data        BYTEA NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  }
  photoTableReady = true;
}
function photoKey(orderId) {
  const secret = process.env.PREMIUM_K_SERVER_SECRET;
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update('check-photo|' + String(orderId).toLowerCase()).digest('hex').slice(0, 40);
}
function photoUrl(orderId) {
  const k = photoKey(orderId);
  return k ? `${API_BASE()}/orders?action=checkPhoto&id=${orderId}&k=${k}` : null;
}
function photoKeyOk(orderId, given) {
  const expected = photoKey(orderId);
  if (!expected || typeof given !== 'string' || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// GET /api/orders?action=checkPhoto&id=<주문 번호>&k=<서명>
async function servePhoto(db, req, res) {
  const id = String(req.query.id || '');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!UUID_RE.test(id) || !photoKeyOk(id, req.query.k)) return res.status(404).send('사진을 찾을 수 없습니다. Not found.');
  const { rows } = await db.query(
    `SELECT mime, data, created_at < now() - make_interval(days => $2) AS expired FROM order_check_photos WHERE order_id = $1`, [id, PHOTO_DAYS]);
  if (!rows[0]) return res.status(404).send('사진을 찾을 수 없습니다. Not found.');
  if (rows[0].expired) return res.status(410).send(`보관 기간(${PHOTO_DAYS}일)이 지난 사진입니다. Expired.`);
  res.setHeader('Content-Type', rows[0].mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline; filename="check-photo"');
  return res.status(200).send(rows[0].data);
}

module.exports = { API_BASE, optionsOf, pickVariant, withVariant, buildServerOrderText, oneLine, multiLine, parsePhoto, ensurePhotoTable, photoUrl, photoKeyOk, servePhoto, PHOTO_DAYS };
