-- migrations/011_order_check_photos.sql
-- v9.0 체크 사진 보관 표. 새 표 하나만 만듭니다. 기존 표·데이터는 바꾸지 않습니다.
--  · 사진은 주문 1건당 1장, 주문이 지워지면 함께 지워집니다.
--  · 여러 번 실행해도 안전합니다 (IF NOT EXISTS). 실행 위치: Site Order DB.
--  · 따로 실행하지 않아도 됩니다 — 체크 사진이 처음 들어올 때 서버(lib/orderExtras.js ensurePhotoTable)가 같은 표를 만듭니다.
BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE IF NOT EXISTS order_check_photos (
  order_id    UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  mime        VARCHAR(20) NOT NULL,
  data        BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMIT;

-- 확인 (결과가 4줄이면 정상)
SELECT column_name, data_type FROM information_schema.columns
 WHERE table_schema = current_schema() AND table_name = 'order_check_photos' ORDER BY ordinal_position;
