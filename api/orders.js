// api/orders.js
//
// SECURITY-CRITICAL FILE — see audit finding F01 (2026-09-11).
// The server NEVER trusts a client-supplied price, unitPrice, or total.
// Every order is repriced here from the `products` table using the
// caller's actual tier, exactly the same way api/products.js prices the
// catalog for display. The client only sends WHAT was ordered (sku, qty,
// mode) — never HOW MUCH it costs.

const db = require('../lib/db');
const { getUserFromToken, getBearerToken } = require('../lib/auth');
const { applyTierPricing, DEFAULT_TIER } = require('../lib/pricing');
const { creditStatus, round2 } = require('../lib/staffCredit');
const { pushNewOrder } = require('../lib/erpOrders');
const { resolveAdmin } = require('../lib/adminAuth');
const { cancelOrder } = require('../lib/orderCancel');
const { nextInvoiceNumber, isInvoiceNumber } = require('../lib/invoiceNumber');   // v9.0 LA 날짜 기준
const { pickVariant, buildServerOrderText, parsePhoto, ensurePhotoTable, photoUrl, servePhoto } = require('../lib/orderExtras');   // v9.0 옵션·메모·체크 사진

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

const MAX_QTY = 100000; // sanity ceiling — not a business rule, just guards against typos/abuse

// 클라이언트가 보낸 { sku, qty, mode }만 신뢰하고, 가격은 전부 서버가
// DB 카탈로그 + 고객 등급으로 다시 계산합니다. 알 수 없는 SKU나 잘못된
// 수량이 있으면 주문 전체를 거부합니다 (부분 반영하지 않음).
// allowUnitForCarton: 직원 계정만 true — 박스 상품도 낱개로 주문 가능 (v8.2). 고객은 기존 화면 규칙대로 박스만.
async function repriceItems(rawItems, tier, allowUnitForCarton = false) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'EMPTY_ITEMS', message: 'No items in the order. 주문할 상품이 없습니다.' };
  }

  const skus = [...new Set(rawItems.map((i) => String(i.sku || '')))].filter(Boolean);
  if (skus.length === 0) {
    return { error: 'EMPTY_ITEMS', message: 'No items in the order. 주문할 상품이 없습니다.' };
  }

  const { rows: productRows } = await db.query(
    `SELECT * FROM products WHERE sku = ANY($1::text[])`,
    [skus]
  );
  const productBySku = new Map(productRows.map((r) => [r.sku, r]));

  const unknownSkus = [];
  const invalidQty = [];
  const invalidMode = [];
  const invalidVariant = [];
  const items = [];
  let total = 0;

  for (const raw of rawItems) {
    const sku = String(raw.sku || '');
    const qty = Number(raw.qty);
    const mode = raw.mode === 'carton' ? 'carton' : 'unit';

    const row = productBySku.get(sku);
    if (!row) { unknownSkus.push(sku); continue; }
    if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_QTY) { invalidQty.push(sku); continue; }
    // 박스 가격이 있는 상품은 박스 단위로만 (직원 계정만 낱개 허용) — 화면 규칙을 서버에서도 동일하게 적용
    if (mode === 'unit' && row.ctn_price !== null && !row.tbd && !allowUnitForCarton) { invalidMode.push(sku); continue; }

    // v9.0 — 뚜껑·색상 옵션. 고른 값은 이 상품에 실제로 있는 옵션이어야 한다
    const picked = pickVariant(row, raw.variant);
    if (picked.invalid) { invalidVariant.push(sku); continue; }
    const extra = picked.variant ? { variant: picked.variant } : {};

    const baseProduct = {
      price: row.price !== null ? Number(row.price) : null,
      ctnPrice: row.ctn_price !== null ? Number(row.ctn_price) : null,
      ctnQty: row.ctn_qty || null,
      tbd: row.tbd,
    };

    if (row.tbd) {
      items.push({
        sku, nameKo: row.name_ko, nameEn: row.name_en, qty, mode,
        unitPrice: null, lineTotal: null, tbd: true, ...extra,
      });
      continue;
    }

    const priced = applyTierPricing(baseProduct, tier);
    const unitPrice = mode === 'carton' ? priced.ctnPrice : priced.price;
    if (unitPrice === null || unitPrice === undefined) { invalidQty.push(sku); continue; }

    const lineTotal = Math.round(unitPrice * qty * 100) / 100;
    total += lineTotal;
    items.push({
      sku, nameKo: row.name_ko, nameEn: row.name_en, qty, mode,
      unitPrice, lineTotal, tbd: false, ...extra,
    });
  }

  if (unknownSkus.length) {
    return { error: 'UNKNOWN_SKU', message: `Unknown product(s): ${unknownSkus.join(', ')}. 알 수 없는 상품이 있습니다.`, detail: unknownSkus };
  }
  if (invalidMode.length) {
    return { error: 'BOX_ONLY', message: `Box(case) orders only for: ${invalidMode.join(', ')}. 박스(케이스) 단위로만 주문할 수 있는 상품입니다.`, detail: invalidMode };
  }
  if (invalidVariant.length) {
    return { error: 'INVALID_OPTION', message: `Please choose the option again for: ${invalidVariant.join(', ')}. 옵션(뚜껑·색상)이 바뀌었습니다. 상품에서 다시 골라주세요.`, detail: invalidVariant };
  }
  if (invalidQty.length) {
    return { error: 'INVALID_QTY', message: `Invalid quantity for: ${invalidQty.join(', ')}. 수량이 올바르지 않습니다.`, detail: invalidQty };
  }

  return { items, total: Math.round(total * 100) / 100 };
}

const ORDER_COLS = 'id, invoice_number, items, total, created_at, staff_credit_applied, amount_due';

// 같은 상품·수량·단위·옵션인지 (순서 무관)
const itemsKey = (items) => {
  const a = Array.isArray(items) ? items : (() => { try { return JSON.parse(items || '[]'); } catch { return []; } })();
  return a.map((i) => [i.sku, Number(i.qty), i.mode, i.variant || ''].join('|')).sort().join('\n');
};

// v9.0 — 화면이 미리 받은 인보이스 번호 확인. 이 거래 안에서 번호를 잠근 뒤 본다.
//  · 같은 사람이 같은 번호·같은 내용으로 하루 안에 이미 접수했으면(인터넷이 끊겨 다시 누른 경우) 그 주문을 돌려준다 → 두 번 접수되지 않음.
//  · 형식이 다르거나 이미 다른 주문이 쓰는 번호면 새 번호를 준다.
async function claimInvoiceNumber(client, wanted, userId, items) {
  if (!isInvoiceNumber(wanted)) return { invoiceNumber: await nextInvoiceNumber() };
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['site-order-invoice|' + wanted]);
  const { rows } = await client.query(
    `SELECT ${ORDER_COLS}, user_id, created_at > now() - interval '1 day' AS recent,
            COALESCE(to_jsonb(orders.*) ->> 'status', 'active') AS status
       FROM orders WHERE invoice_number = $1 ORDER BY created_at DESC`, [wanted]);
  if (!rows.length) return { invoiceNumber: wanted };
  const same = rows.find((r) => r.user_id === userId && r.recent && r.status !== 'cancelled' && itemsKey(r.items) === itemsKey(items));
  if (same) {
    const { user_id, recent, status, ...order } = same;
    return { existing: order };
  }
  return { invoiceNumber: await nextInvoiceNumber() };
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  // v9.0 — 주문 이메일·ERP에 적힌 체크 사진 주소 (서명이 맞아야 열림)
  if (req.method === 'GET' && req.query.action === 'checkPhoto') {
    try { return await servePhoto(db, req, res); }
    catch (err) { console.error('[check-photo]', err.message); return res.status(500).send('사진을 불러오지 못했습니다. Error.'); }
  }

  // v8.10 — 주문 취소: ERP "신규주문알림"에서 취소하면 ERP 서버가 서버 간 비밀키로 부른다(또는 Site Order 관리자).
  // 고객은 이 경로로 취소할 수 없다.
  if (req.method === 'POST' && req.query.action === 'cancel') {
    try {
      const admin = await resolveAdmin(req);
      if (!admin) return res.status(403).json({ error: 'FORBIDDEN', message: '관리자만 주문을 취소할 수 있습니다.' });
      const b = req.body || {};
      const by = admin.via === 'erp' ? `ERP:${admin.erpUserId}${admin.name ? ' ' + admin.name : ''}` : `site:${admin.phone || admin.id}`;
      const r = await cancelOrder(db, { orderId: b.orderId, reason: b.reason, note: typeof b.note === 'string' ? b.note : null, by });
      if (!r.ok) return res.status(r.status).json({ error: r.error, message: r.message });
      console.log('[order-cancel]', JSON.stringify({ orderId: String(b.orderId || ''), invoice: r.invoiceNumber, reason: b.reason, by, already: r.alreadyCancelled,
        creditReturned: r.creditReturned, shop: { checked: r.shop.checked, paid: r.shop.paid.length, closed: r.shop.closed.length, unmatched: r.shop.unmatched, error: r.shop.error || null } }));
      return res.json(r);
    } catch (err) {
      console.error('[order-cancel]', err.message);
      return res.status(500).json({ error: 'SERVER_ERROR', message: '주문 취소 중 오류가 발생했습니다.' });
    }
  }

  if (req.method === 'GET') {
    const user = await getUserFromToken(getBearerToken(req));
    if (!user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Login required. 로그인이 필요합니다.' });
    const { rows } = await db.query(
      `SELECT id, invoice_number, customer_name, address, rep_name, delivery_method, payment_method, items, total, order_text, created_at,
              staff_credit_applied, COALESCE(amount_due, total) AS amount_due,
              COALESCE(to_jsonb(o.*) ->> 'status', 'active') AS status, to_jsonb(o.*) ->> 'cancelled_at' AS cancelled_at
       FROM orders o WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [user.id]
    );
    // 직원 계정이면 이번 달 크레딧 현황을 함께 돌려줌 (화면 상단 표시용)
    const staffCredit = user.is_staff ? await creditStatus(db, user.id) : null;
    return res.json({ orders: rows, staffCredit });
  }

  if (req.method === 'PATCH') {
    // 프론트가 서버 응답(가격/합계)을 받아 영수증 텍스트를 만든 뒤, 그 텍스트만
    // 여기로 붙여넣습니다. 가격/합계/아이템은 이 경로로 절대 수정할 수 없습니다.
    const user = await getUserFromToken(getBearerToken(req));
    if (!user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Login required. 로그인이 필요합니다.' });
    const { id, orderText } = req.body;
    if (!id || typeof orderText !== 'string') return res.status(400).json({ error: 'INVALID_BODY' });
    const { rows } = await db.query(
      `UPDATE orders SET order_text = $1 WHERE id = $2 AND user_id = $3 RETURNING id`,
      [orderText, id, user.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'NOT_FOUND' });
    return res.status(204).end();
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    // 인보이스 번호 발급도 로그인 + 승인된 고객만 가능합니다 (예전엔 익명으로도
    // 번호 카운터를 소모할 수 있었던 구멍을 막았습니다 — audit S06).
    const user = await getUserFromToken(getBearerToken(req));
    if (!user) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Login required. 로그인이 필요합니다.' });
    if (!user.approved) return res.status(403).json({ error: 'NOT_APPROVED', message: 'Your account is not approved yet. 계정이 아직 승인되지 않았습니다.' });
    if (user.must_change_password) return res.status(403).json({ error: 'MUST_CHANGE_PASSWORD', message: 'Please change your password first. 먼저 본인 비밀번호로 바꿔주세요.' });

    if (req.query.action === 'reserve') {
      const invoiceNumber = await nextInvoiceNumber();
      return res.status(200).json({ invoiceNumber });
    }

    const {
      customerName, address, repName,
      deliveryMethod, paymentMethod, items: rawItems, invoiceNumber,
      notes, contactPhone, contactEmail, checkPhoto,   // v9.0
    } = req.body;

    const priced = await repriceItems(rawItems, user.tier || DEFAULT_TIER, !!user.is_staff);
    if (priced.error) return res.status(400).json(priced);

    const photo = checkPhoto ? parsePhoto(checkPhoto) : null;
    if (photo) await ensurePhotoTable(db).catch((e) => console.error('[check-photo] table:', e.message));

    // 직원 월 크레딧 — 같은 직원의 주문을 한 줄로 세워(사용자 행 잠금) 동시에 두 번 눌러도
    // 이번 달 크레딧을 넘게 쓰지 못하게 합니다. 고객 주문은 크레딧 0, 결제할 금액 = 합계.
    const client = await db.pool.connect();
    let rows, staffCredit = null, duplicate = false, photoSaved = false;
    try {
      await client.query('BEGIN');
      const claim = await claimInvoiceNumber(client, invoiceNumber, user.id, priced.items);
      if (claim.existing) {
        rows = [claim.existing];
        duplicate = true;
      } else {
        let creditApplied = 0;
        if (user.is_staff) {
          await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
          const before = await creditStatus(client, user.id);
          creditApplied = round2(Math.min(Number(priced.total) || 0, before.remaining));
        }
        const amountDue = round2(Math.max(0, (Number(priced.total) || 0) - creditApplied));
        ({ rows } = await client.query(
          `INSERT INTO orders (user_id, phone, customer_name, address, rep_name, delivery_method, payment_method, items, total, order_text, invoice_number, staff_credit_applied, amount_due)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${ORDER_COLS}`,
          [
            user.id,
            user.phone,
            customerName || null,
            address || null,
            repName || null,
            deliveryMethod || null,
            paymentMethod || null,
            JSON.stringify(priced.items),
            priced.total,
            null,
            claim.invoiceNumber,
            creditApplied,
            amountDue,
          ]
        ));
      }
      // 체크 사진 — 저장에 실패해도 주문은 그대로 접수한다 (화면이 "사진 전송 실패"로 안내)
      if (photo) {
        await client.query('SAVEPOINT check_photo');
        try {
          await client.query(
            `INSERT INTO order_check_photos (order_id, mime, data) VALUES ($1,$2,$3)
             ON CONFLICT (order_id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data`,
            [rows[0].id, photo.mime, photo.data]);
          await client.query('RELEASE SAVEPOINT check_photo');
          photoSaved = true;
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT check_photo');
          console.error('[check-photo] not saved:', e.message);
        }
      }
      const checkPhotoUrl = photoSaved ? photoUrl(rows[0].id) : null;
      if (photoSaved && !checkPhotoUrl) photoSaved = false;   // 주소를 만들 수 없으면(비밀키 없음) 전달된 것이 아니다
      rows[0].check_photo_url = checkPhotoUrl;
      // 메모·연락처·사진 주소를 적은 주문서 본문 — ERP로 이 글이 간다. 화면이 전체 영수증을 보내면(PATCH) 그것으로 바뀐다.
      if (!duplicate) {
        await client.query('UPDATE orders SET order_text = $1 WHERE id = $2',
          [buildServerOrderText({ invoiceNumber: rows[0].invoice_number, contactPhone, contactEmail, checkPhotoUrl, notes }), rows[0].id]);
      }
      if (user.is_staff) staffCredit = await creditStatus(client, user.id);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }

    // 2026-10-13 — 저장된 주문을 바로 ERP "신규주문알림"으로 보냄 (서버 간). 실패해도 고객 주문은 성공 —
    // ERP의 "Site Order 주문 점검·재전송"으로 다시 보낼 수 있다 (같은 주문은 ERP가 중복 저장하지 않음).
    const erp = await pushNewOrder(db.query, rows[0].id);
    return res.status(duplicate ? 200 : 201).json({
      order: rows[0], staffCredit, erpSent: !!erp.ok, duplicate,
      checkPhotoSaved: checkPhoto ? photoSaved : null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'SERVER_ERROR' });
  }
};
