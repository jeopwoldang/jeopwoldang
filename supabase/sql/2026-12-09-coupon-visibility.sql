-- 2026-12-09 주문서 「이벤트 쿠폰」 입력칸 노출 판정
-- 발급된 쿠폰이 실제로 쓸 수 있는 상태일 때만 주문서에 입력칸을 보여 주고,
-- 쿠폰이 없거나 만료·중지·소진되면 입력칸을 숨긴다.
--   jwd_has_active_coupon(p_items jsonb) → boolean
--     p_items: 장바구니 [{id, amount}] (선택). 비우면 "아무 활성 쿠폰이나 있는지"만 본다.
--     특정 상품 대상 쿠폰뿐이면, 장바구니에 그 상품이 담겼을 때만 true.
-- 쿠폰 코드 목록은 anon 에 노출하지 않는다 — SECURITY DEFINER 로 boolean 만 돌려준다.

create or replace function public.jwd_has_active_coupon(
  p_items jsonb default '[]'::jsonb
) returns boolean
language sql
security definer
stable
set search_path to 'public'
as $function$
  select exists (
    select 1
      from public.coupons c
     where c.revoked = false
       and (c.expires_at is null or c.expires_at > now())
       and (
         case when c.is_public
           then c.max_uses is null
                or (select count(*) from public.coupon_redemptions r where r.code = c.code) < c.max_uses
           else c.used_at is null
         end
       )
       and (
         coalesce(array_length(c.targets, 1), 0) = 0
         or jsonb_array_length(coalesce(p_items, '[]'::jsonb)) = 0
         or exists (
           select 1
             from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) it
            where (it->>'id') = any (c.targets)
         )
       )
  );
$function$;

grant execute on function public.jwd_has_active_coupon(jsonb) to anon, authenticated;
