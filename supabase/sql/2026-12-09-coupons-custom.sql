-- 2026-12-09 이벤트 쿠폰 자유 커스텀 (대상 상품 · 정액/정률 · 최소 주문금액 · 만료 · 사용 횟수)
-- 관리자센터 「이벤트 쿠폰」이 public.coupons 에 이 값들을 넣고,
-- 주문서(store/index.html)는 RPC 두 개로만 조건 확인·사용 처리한다.
--   jwd_coupon_quote(code, items[{id,amount}], subtotal) → 이 주문에 적용할 할인액
--   jwd_coupon_use(code, order_id, email, phone, items, amount) → 사용 처리(1회용/공용 1인 1회/총 횟수)

-- 1) 쿠폰 테이블에 자유 설정용 컬럼 추가 (기존 데이터·컬럼은 그대로)
alter table public.coupons add column if not exists targets text[];                          -- null/빈 값 = 전체 상품
alter table public.coupons add column if not exists discount_type text not null default 'amount';  -- amount | percent
alter table public.coupons add column if not exists min_amount integer not null default 0;   -- 최소 주문금액
alter table public.coupons add column if not exists max_discount integer;                    -- 정률 쿠폰의 최대 할인액(선택)
alter table public.coupons alter column kind set default 'all';                              -- 예전 'newyear2027' 고정 해제

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'coupons_discount_type_chk') then
    alter table public.coupons add constraint coupons_discount_type_chk check (discount_type in ('amount', 'percent'));
  end if;
end $$;

-- 2) 조건 확인 — 화면이 보낸 장바구니(상품 id·금액)로 실제 적용 가능한 할인액을 계산
create or replace function public.jwd_coupon_quote(
  p_code text,
  p_items jsonb default '[]'::jsonb,
  p_subtotal integer default 0
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  c public.coupons;
  v_used integer := 0;
  v_subtotal integer := greatest(coalesce(p_subtotal, 0), 0);
  v_items_total integer := 0;
  v_eligible integer := 0;
  v_disc integer := 0;
begin
  select * into c from public.coupons where upper(code) = upper(btrim(p_code));
  if not found then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  if c.revoked then return jsonb_build_object('ok', false, 'reason', 'revoked'); end if;
  if c.expires_at is not null and now() > c.expires_at then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;

  if c.is_public then
    select count(*) into v_used from public.coupon_redemptions where code = c.code;
    if c.max_uses is not null and v_used >= c.max_uses then
      return jsonb_build_object('ok', false, 'reason', 'used');
    end if;
  else
    if c.used_at is not null then return jsonb_build_object('ok', false, 'reason', 'used'); end if;
  end if;

  select coalesce(sum(greatest(coalesce((it->>'amount')::int, 0), 0)), 0)
    into v_items_total
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) it;
  if v_subtotal = 0 then v_subtotal := v_items_total; end if;

  if coalesce(array_length(c.targets, 1), 0) = 0 then
    v_eligible := v_subtotal;
  else
    select coalesce(sum(greatest(coalesce((it->>'amount')::int, 0), 0)), 0)
      into v_eligible
      from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) it
      where (it->>'id') = any (c.targets);
    if v_eligible <= 0 then
      return jsonb_build_object('ok', false, 'reason', 'target', 'targets', to_jsonb(c.targets));
    end if;
  end if;

  if coalesce(c.min_amount, 0) > 0 and v_subtotal < c.min_amount then
    return jsonb_build_object('ok', false, 'reason', 'min_amount', 'min_amount', c.min_amount, 'subtotal', v_subtotal);
  end if;

  if coalesce(c.discount_type, 'amount') = 'percent' then
    v_disc := floor(v_eligible::numeric * greatest(coalesce(c.discount, 0), 0)::numeric / 100.0)::int;
    if coalesce(c.max_discount, 0) > 0 then v_disc := least(v_disc, c.max_discount); end if;
  else
    v_disc := greatest(coalesce(c.discount, 0), 0);
  end if;
  v_disc := least(v_disc, v_eligible);
  if v_disc <= 0 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;

  return jsonb_build_object(
    'ok', true,
    'code', c.code,
    'label', c.label,
    'kind', c.kind,
    'discount', v_disc,
    'discount_type', coalesce(c.discount_type, 'amount'),
    'discount_value', c.discount,
    'max_discount', c.max_discount,
    'min_amount', coalesce(c.min_amount, 0),
    'targets', to_jsonb(coalesce(c.targets, '{}'::text[])),
    'is_public', c.is_public,
    'max_uses', c.max_uses,
    'used_count', v_used,
    'eligible', v_eligible,
    'expires_at', c.expires_at
  );
end
$function$;

-- 3) 사용 처리 — 주문번호·이메일·연락처로 1회용/공용(1인 1회)/총 횟수를 서버에서 확정
drop function if exists public.jwd_coupon_use(text, text, text, text);
drop function if exists public.jwd_coupon_use(text, text, text);
drop function if exists public.jwd_coupon_use(text, text);

create or replace function public.jwd_coupon_use(
  p_code text,
  p_order_id text,
  p_email text default null,
  p_phone text default null,
  p_items jsonb default '[]'::jsonb,
  p_amount integer default 0
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  c public.coupons;
  q jsonb;
  ek text;
  pk text;
  n integer := 0;
begin
  q := public.jwd_coupon_quote(p_code, p_items, p_amount);
  if (q->>'ok')::boolean is not true then return q; end if;

  select * into c from public.coupons where upper(code) = upper(btrim(p_code)) for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  if c.revoked then return jsonb_build_object('ok', false, 'reason', 'revoked'); end if;
  if c.expires_at is not null and now() > c.expires_at then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;

  if c.is_public then
    select count(*) into n from public.coupon_redemptions where code = c.code;
    if c.max_uses is not null and n >= c.max_uses then return jsonb_build_object('ok', false, 'reason', 'used'); end if;
    ek := nullif(lower(btrim(coalesce(p_email, ''))), '');
    pk := nullif(regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g'), '');
    if ek is null and pk is null then return jsonb_build_object('ok', false, 'reason', 'identity'); end if;
    begin
      insert into public.coupon_redemptions (code, order_id, email, phone)
      values (c.code, nullif(btrim(coalesce(p_order_id, '')), ''), ek, pk);
    exception when unique_violation then
      return jsonb_build_object('ok', false, 'reason', 'used');
    end;
  else
    update public.coupons
       set used_at = now(), used_order_id = nullif(btrim(coalesce(p_order_id, '')), '')
     where code = c.code and used_at is null
     returning * into c;
    if not found then return jsonb_build_object('ok', false, 'reason', 'used'); end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', c.code,
    'label', c.label,
    'kind', c.kind,
    'discount', (q->>'discount')::int,
    'is_public', c.is_public
  );
end
$function$;

-- 4) 쿠폰 삭제·사용기록 삭제 권한 — 기존 coupons 정책은 SELECT/INSERT/UPDATE 만 있어 삭제 버튼이 실패했다
 do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'coupons' and policyname = 'coupons_admin_delete') then
    create policy coupons_admin_delete on public.coupons for delete to authenticated using (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'coupon_redemptions' and policyname = 'redemptions_admin_delete') then
    create policy redemptions_admin_delete on public.coupon_redemptions for delete to authenticated using (true);
  end if;
end $$;

-- 정책만으로는 부족하다 — 테이블 권한(GRANT DELETE)도 있어야 삭제된다(403 permission denied)
grant delete on public.coupons to authenticated;
grant delete on public.coupon_redemptions to authenticated;

grant execute on function public.jwd_coupon_quote(text, jsonb, integer) to anon, authenticated;
grant execute on function public.jwd_coupon_use(text, text, text, text, jsonb, integer) to anon, authenticated;
