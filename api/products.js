// api/products.js
// Returns the full catalog FROM THE DATABASE (previously a static JSON
// file that required a code deploy to change — now the admin can edit
// prices/products directly via api/admin/products.js + the admin page).
//
// If the caller has a valid, APPROVED session, real prices are included.
// Otherwise, prices are stripped and replaced with a `locked: true` flag
// so the frontend can show the blinking "login to see price" prompt.

const { getUserFromToken, getBearerToken } = require('../lib/auth');
const db = require('../lib/db');
const { applyTierPricingToAll, DEFAULT_TIER } = require('../lib/pricing');
const { maybeAutoSync } = require('../lib/erpCatalogAuto');
const { productsSql, pagesSql, productImageUrl, pageImageUrl, serveImage } = require('../lib/productImages');   // v9.0

// v8.12 — ERP → 주문 사이트 자동 연동(lib/erpCatalogAuto.js: 신상품 추가 + 가격 반영). 실제 ERP 조회는 10분에 한 번(DB 상태 줄로 판단)이고,
// 그 판단 쿼리도 서버 한 대당 1분에 한 번만 한다. 일괄 맞추기 전(상태 표 없음)이나 꺼져 있으면 아무것도 하지 않는다.
// 실패해도 상품 목록 응답에는 영향이 없고, 어떤 경우에도 상품 목록을 6초 넘게 붙잡지 않는다.
let nextAutoSyncCheck = 0;
function autoSyncTick() {
  const now = Date.now();
  if (now < nextAutoSyncCheck) return Promise.resolve(null);
  nextAutoSyncCheck = now + 60 * 1000;
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 6000); });
  return Promise.race([maybeAutoSync(db).catch(() => null), deadline]).finally(() => clearTimeout(timer));
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function rowToProduct(r) {
  return {
    cat: r.cat, nameKo: r.name_ko, nameEn: r.name_en, sku: r.sku,
    price: Number(r.price), ctnPrice: r.ctn_price !== null ? Number(r.ctn_price) : undefined,
    ctnQty: r.ctn_qty || undefined, img: r.img || undefined, imgPage: r.img_page || undefined,
    url: r.url || undefined, spec: r.spec || undefined,
    lidOptions: r.lid_options || undefined, colorOptions: r.color_options || undefined,
    tbd: r.tbd,
  };
}

function stripPrices(p) {
  const { price, ctnPrice, ctnQty, ...rest } = p;
  return { ...rest, locked: true };
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    // v9.0 — 사진 한 장만 (로그인·방문 기록·ERP 연동 확인 없이 바로)
    if (req.method === 'GET' && (req.query.image !== undefined || req.query.pageImage !== undefined)) return await serveImage(db, req, res);
    const imageUrls = req.query.images === 'url';

    const token = getBearerToken(req);
    const user = await getUserFromToken(token);
    // 직원 초기 비밀번호 상태(must_change_password)에서는 비밀번호를 바꾸기 전까지 가격을 숨깁니다.
    const canSeePrices = !!(user && user.approved && !user.must_change_password);

    const deviceId = req.query.deviceId || null;
    if (deviceId || user) {
      db.query(
        `INSERT INTO behavior_events (user_id, phone, device_id, event_type) VALUES ($1,$2,$3,'view_catalog')`,
        [user ? user.id : null, user ? user.phone : null, deviceId]
      ).catch(() => {});
    }

    // 자동 연동을 먼저 끝내고 목록을 읽는다 — 이번에 들어간 신상품·바뀐 가격이 이 응답에 바로 보이게(ERP 조회는 최대 3초, 10분에 한 번)
    await autoSyncTick();

    const [{ rows: productRows }, { rows: imgRows }] = await Promise.all([
      db.query(imageUrls ? productsSql() : 'SELECT * FROM products ORDER BY cat, sort_order, name_ko'),
      db.query(imageUrls ? pagesSql() : 'SELECT page_number, img FROM togo_page_images'),
    ]);

    if (imageUrls) productRows.forEach((r) => { r.img = productImageUrl(r); });
    const products = productRows.map(rowToProduct);
    const togoPageImages = {};
    imgRows.forEach(r => { togoPageImages[r.page_number] = imageUrls ? pageImageUrl(r) : r.img; });

    // 승인된 고객에게만 가격을 보여주되, 그 고객의 등급(tier)에 맞춰
    // 박스단가를 조정합니다 (Tier1=기존가, Tier2=+10%, Tier3=+15%).
    const tieredProducts = canSeePrices
      ? applyTierPricingToAll(products, user.tier || DEFAULT_TIER)
      : products;

    const outProducts = canSeePrices ? tieredProducts : tieredProducts.map(stripPrices);

    return res.json({
      products: outProducts,
      togoPageImages,
      pricesVisible: canSeePrices,
      approved: user ? user.approved : null,
      tier: user ? (user.tier || DEFAULT_TIER) : null,
      mustChangePassword: user ? !!user.must_change_password : null,
      isStaff: user ? !!user.is_staff : null,   // v8.7 — 화면이 직원 표시(낱개 주문·크레딧)를 서버 값으로 맞추도록
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'SERVER_ERROR' });
  }
};
