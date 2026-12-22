// lib/productImages.js — v9.0 상품 사진을 목록과 따로 내려준다
//  예전: /api/products 한 번에 모든 사진(약 14MB)을 글자로 바꿔 함께 보냄 → 휴대폰에서 첫 화면이 느림.
//  지금: 화면이 ?images=url 을 붙이면 사진 자리에 주소만 넣어 보내고, 사진은 화면에 보일 때 한 장씩 받는다.
//        주소에 사진 내용의 지문(v)이 있어 사진이 바뀌면 주소도 바뀐다 → 오래 저장해 두어도 안전하다.
//  ?images=url 이 없으면 예전 그대로 (이미 열려 있는 예전 화면·다른 프로그램을 위해).
const { API_BASE } = require('./orderExtras');

const VER = (col) => `left(md5(${col}), 12)`;
const IS_DATA = (col) => `${col} LIKE 'data:%'`;
const DATA_RE = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

const productsSql = () =>
  `SELECT id, cat, name_ko, name_en, sku, price, ctn_price, ctn_qty, img_page, url, spec, lid_options, color_options, tbd,
          CASE WHEN ${IS_DATA('img')} THEN NULL ELSE img END AS img,
          CASE WHEN ${IS_DATA('img')} THEN ${VER('img')} END AS img_ver
     FROM products ORDER BY cat, sort_order, name_ko`;
const pagesSql = () =>
  `SELECT page_number, CASE WHEN ${IS_DATA('img')} THEN NULL ELSE img END AS img, CASE WHEN ${IS_DATA('img')} THEN ${VER('img')} END AS img_ver FROM togo_page_images`;

const productImageUrl = (r) => (r.img_ver ? `${API_BASE()}/products?image=${encodeURIComponent(r.id)}&v=${r.img_ver}` : r.img);
const pageImageUrl = (r) => (r.img_ver ? `${API_BASE()}/products?pageImage=${encodeURIComponent(r.page_number)}&v=${r.img_ver}` : r.img);

// GET /api/products?image=<상품 번호>&v=<지문>  또는  ?pageImage=<쪽 번호>&v=<지문>
async function serveImage(db, req, res) {
  const isPage = req.query.pageImage !== undefined;
  const key = String(isPage ? req.query.pageImage : req.query.image);
  const notFound = () => { res.setHeader('Cache-Control', 'public, max-age=60'); return res.status(404).send('Not found'); };
  if (!/^[A-Za-z0-9-]{1,40}$/.test(key)) return notFound();
  const { rows } = await db.query(
    isPage ? `SELECT img, ${VER('img')} AS ver FROM togo_page_images WHERE page_number::text = $1`
           : `SELECT img, ${VER('img')} AS ver FROM products WHERE id::text = $1`, [key]);
  const m = rows[0] && rows[0].img ? DATA_RE.exec(rows[0].img) : null;
  if (!m) return notFound();
  res.setHeader('Content-Type', m[1].toLowerCase().replace('image/jpg', 'image/jpeg'));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', String(req.query.v || '') === rows[0].ver
    ? 'public, max-age=31536000, s-maxage=31536000, immutable'
    : 'public, max-age=300');
  return res.status(200).send(Buffer.from(m[2], 'base64'));
}

module.exports = { productsSql, pagesSql, productImageUrl, pageImageUrl, serveImage };
