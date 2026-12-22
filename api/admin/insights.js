// api/admin/insights.js
// GET /api/admin/insights?phone=... -> recent behavior events for one customer
// GET /api/admin/insights -> most-viewed / most-added products across everyone (last 30 days)
// GET /api/admin/insights?export=prices -> full catalog with Platinum/Gold/Silver pricing (CSV export)
// v2.5 — ERP "Site Order 관리" 메뉴에서도 조회 (lib/adminAuth.js). 조회 전용이라 ERP의
// C-Level·Director·Sales·Accountant 모두 볼 수 있다 (영업사원은 모든 거래처 실적 조회 — 회사 결정).

const db = require('../../lib/db');
const { NOT_CANCELLED } = require('../../lib/orderCancel');   // v8.10 취소된 주문은 매출·인센티브에서 뺀다
const { resolveAdmin } = require('../../lib/adminAuth');
const { applyTierPricing } = require('../../lib/pricing');
const { TZ } = require('../../lib/staffCredit');   // v9.1 월별 매출·영업사원 인센티브를 LA 시간의 달로 묶는다 (대표님 승인 2026-12-22)

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

module.exports = async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const admin = await resolveAdmin(req);
  if (!admin) return res.status(403).json({ error: 'FORBIDDEN' });

  // 관리자 화면의 "상품 가격 CSV 내보내기" 버튼용 — 전체 도매가(Platinum/Gold/Silver
  // 등급별)를 한 번에 내려줍니다. 다른 조회들과 달리 최근 30일 등 기간 제한 없이
  // 카탈로그 전체를 그대로 반환합니다.
  if (req.query.export === 'prices') {
    const { rows } = await db.query('SELECT * FROM products ORDER BY cat, sort_order, name_ko');
    const products = rows.map((r) => {
      const base = {
        cat: r.cat,
        nameKo: r.name_ko,
        nameEn: r.name_en,
        sku: r.sku,
        price: r.price !== null ? Number(r.price) : null,
        ctnPrice: r.ctn_price !== null ? Number(r.ctn_price) : null,
        ctnQty: r.ctn_qty || null,
        spec: r.spec || null,
        tbd: r.tbd,
      };
      const gold = applyTierPricing(base, 'tier2');
      const silver = applyTierPricing(base, 'tier3');
      return {
        cat: base.cat,
        nameKo: base.nameKo,
        nameEn: base.nameEn,
        sku: base.sku,
        spec: base.spec,
        ctnQty: base.ctnQty,
        tbd: base.tbd,
        platinumUnitPrice: base.price,
        platinumCtnPrice: base.ctnPrice,
        goldUnitPrice: gold.price,
        goldCtnPrice: gold.ctnPrice,
        silverUnitPrice: silver.price,
        silverCtnPrice: silver.ctnPrice,
      };
    });
    return res.json({ products });
  }

  const { phone } = req.query;

  if (phone) {
    const { rows } = await db.query(
      `SELECT event_type, sku, detail, created_at FROM behavior_events
       WHERE phone = $1 ORDER BY created_at DESC LIMIT 200`,
      [phone.replace(/[^0-9]/g, '')]
    );
    return res.json({ phone, events: rows });
  }

  const { rows } = await db.query(`
    SELECT COALESCE(p.name_ko, be.sku) AS product_name, be.sku, be.event_type, count(*) AS n
    FROM behavior_events be
    LEFT JOIN products p ON p.sku = be.sku
    WHERE be.sku IS NOT NULL AND be.created_at > now() - interval '30 days'
    GROUP BY p.name_ko, be.sku, be.event_type
    ORDER BY n DESC
    LIMIT 50
  `);

  // ===== 정확한 "방문(세션)" 재구성 =====
  // 기존에는 이벤트 건수를 그냥 셌는데, 그러면 한 번 들어와서 상품을 10개 본 사람과
  // 10번 따로 들어와서 1개씩 본 사람이 똑같이 "10"으로 보이는 문제가 있었습니다.
  // 그래서 같은 고객의 이벤트를 시간순으로 보다가 30분 이상 공백이 있으면 새로운
  // 방문(세션)으로 구분합니다 (웹 분석에서 흔히 쓰는 표준적인 방식).
  // 방문당 체류시간은 그 방문 안의 첫 이벤트~마지막 이벤트 사이 시간으로 근사합니다.
  // (마지막 클릭 이후 화면을 계속 보고 있던 시간까지는 알 수 없다는 한계는 있습니다.)
  const { rows: activeUsers } = await db.query(`
    WITH ordered AS (
      SELECT phone, created_at,
             LAG(created_at) OVER (PARTITION BY phone ORDER BY created_at) AS prev_at
      FROM behavior_events
      WHERE phone IS NOT NULL AND created_at > now() - interval '30 days'
    ),
    flagged AS (
      SELECT phone, created_at,
             CASE WHEN prev_at IS NULL OR created_at - prev_at > interval '30 minutes'
                  THEN 1 ELSE 0 END AS is_new_visit
      FROM ordered
    ),
    visit_ids AS (
      SELECT phone, created_at,
             SUM(is_new_visit) OVER (PARTITION BY phone ORDER BY created_at) AS visit_seq
      FROM flagged
    ),
    visits AS (
      SELECT phone, visit_seq,
             min(created_at) AS visit_start,
             max(created_at) AS visit_end
      FROM visit_ids
      GROUP BY phone, visit_seq
    )
    SELECT phone,
           count(*) AS visit_count,
           max(visit_end) AS last_seen,
           round(avg(extract(epoch FROM (visit_end - visit_start)))) AS avg_visit_seconds,
           (array_agg(extract(epoch FROM (visit_end - visit_start)) ORDER BY visit_end DESC))[1] AS last_visit_seconds,
           RANK() OVER (ORDER BY count(*) DESC) AS activity_rank
    FROM visits
    GROUP BY phone
    ORDER BY last_seen DESC
    LIMIT 50
  `);

  // 인기 상품별로 실제 조회/장바구니에 담은 고객 목록 (관리자 화면에서 "전체보기"용)
  const { rows: topSkuViewersRaw } = await db.query(`
    SELECT sku, event_type, phone, max(created_at) AS last_interacted
    FROM behavior_events
    WHERE sku IS NOT NULL AND phone IS NOT NULL AND created_at > now() - interval '30 days'
    GROUP BY sku, event_type, phone
    ORDER BY sku, event_type, last_interacted DESC
  `);
  const topSkuViewers = topSkuViewersRaw.map(r => ({
    sku: r.sku,
    eventType: r.event_type,
    phone: r.phone,
    lastInteracted: r.last_interacted,
  }));

  // 휴면 고객: 승인된 고객인데 behavior_events 기록이 30일 넘게 없는 경우
  // (한 번도 활동 기록이 없는 경우도 포함 — last_seen이 null)
  const { rows: dormantCustomers } = await db.query(`
    WITH last_activity AS (
      SELECT phone, max(created_at) AS last_seen
      FROM behavior_events
      GROUP BY phone
    )
    SELECT u.phone, u.company_name, u.created_at AS joined_at, la.last_seen
    FROM users u
    LEFT JOIN last_activity la ON la.phone = u.phone
    WHERE u.approved = true
      AND (la.last_seen IS NULL OR la.last_seen < now() - interval '30 days')
    ORDER BY la.last_seen ASC NULLS FIRST
    LIMIT 100
  `);

  // 고객별 총 구매액 랭킹 (전체 기간 누적)
  const { rows: customerRanking } = await db.query(`
    SELECT phone, max(customer_name) AS customer_name,
           count(*) AS order_count, COALESCE(sum(total), 0) AS total_spent
    FROM orders
    WHERE phone IS NOT NULL AND ${NOT_CANCELLED()}
    GROUP BY phone
    ORDER BY total_spent DESC
    LIMIT 100
  `);

  // 월별 매출 추이 (최근 12개월)
  const { rows: monthlyRevenueRaw } = await db.query(`
    SELECT to_char(created_at AT TIME ZONE '${TZ}', 'YYYY-MM') AS month,
           count(*) AS order_count,
           COALESCE(sum(total), 0) AS total_sales
    FROM orders
    WHERE created_at > now() - interval '12 months' AND ${NOT_CANCELLED()}
    GROUP BY month
    ORDER BY month ASC
  `);
  const monthlyRevenue = monthlyRevenueRaw.map(r => ({
    month: r.month,
    orderCount: Number(r.order_count),
    totalSales: Number(r.total_sales),
  }));

  // 영업사원(rep_name)별 · 월별 매출 집계 + 5% 인센티브 계산
  const { rows: byRepMonth } = await db.query(`
    SELECT rep_name,
           to_char(created_at AT TIME ZONE '${TZ}', 'YYYY-MM') AS month,
           count(*) AS order_count,
           COALESCE(sum(total), 0) AS total_sales
    FROM orders
    WHERE rep_name IS NOT NULL AND rep_name <> '' AND ${NOT_CANCELLED()}
    GROUP BY rep_name, month
    ORDER BY month DESC, total_sales DESC
  `);
  const salesByRepMonth = byRepMonth.map(r => ({
    repName: r.rep_name,
    month: r.month,
    orderCount: Number(r.order_count),
    totalSales: Number(r.total_sales),
    incentive: Math.round(Number(r.total_sales) * 0.05 * 100) / 100, // 주문 총액의 5% 인센티브
  }));

  return res.json({ topSkus: rows, topSkuViewers, activeUsers, salesByRepMonth, dormantCustomers, customerRanking, monthlyRevenue });
};
