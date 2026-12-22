// lib/invoiceNumber.js — v9.0 인보이스 번호
//  · 날짜와 연도는 LA 시간 기준 (서버 시계는 UTC라 예전에는 LA 오후 4~5시 이후 주문이 다음 날 날짜로,
//    12월 31일 오후 4시 이후 주문이 다음 해 번호로 찍혔다).
const db = require('./db');

const TZ = 'America/Los_Angeles';
const FORMAT = /^\d{2}-\d{4}\d{4,6}$/;   // 26-12220101 (연-월일+순번)

function laDate(now = new Date()) {
  const p = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)) p[type] = value;
  return { year: Number(p.year), mm: p.month, dd: p.day };
}

async function nextInvoiceNumber(now = new Date()) {
  const { year, mm, dd } = laDate(now);
  const { rows } = await db.query(
    `INSERT INTO invoice_counters (year, counter) VALUES ($1, 100)
     ON CONFLICT (year) DO UPDATE SET counter = invoice_counters.counter + 1
     RETURNING counter`,
    [year]
  );
  return `${String(year).slice(-2)}-${mm}${dd}${String(rows[0].counter).padStart(4, '0')}`;
}

const isInvoiceNumber = (v) => typeof v === 'string' && FORMAT.test(v);

module.exports = { nextInvoiceNumber, isInvoiceNumber, laDate, TZ };
