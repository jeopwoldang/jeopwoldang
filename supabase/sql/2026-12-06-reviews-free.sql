-- 접월당 자사몰 후기 — 자유 즉시 등록 + 기본 스팸 방어 (2026-12-06 적용)
--
-- 이 파일은 Supabase SQL Editor에서 실제로 실행한 정의입니다(실행본은 한 줄로 압축되어 있었고, 여기서는 읽기 좋게 정리했습니다).
-- 적용 시각: 2026-12-06 22:43 KST 무렵, 프로젝트 jeopwoldang-shop (oxolhemvfmjabcxmxeuh)
--
-- 바뀐 점
--   · 고객이 [후기 작성하기]에서 남긴 후기는 주문번호·성함 확인이나 관리자 승인 없이 곧바로
--     status='approved' 로 저장됩니다(즉시 노출).
--   · 스팸 기본 방어
--       - 허니팟(p_honey) 값이 있으면 아무것도 저장하지 않습니다.
--       - 상품 id 형식, 닉네임(1~20자), 별점(1~5), 내용(5~500자) 검사
--       - 링크·이메일·도메인(.com/.kr/...)·국내 전화번호 패턴 차단
--       - 같은 글자 10회 이상 반복 차단
--       - 같은 내용 30분 내 재등록 차단
--       - 같은 IP(프록시의 x-forwarded-for, md5 해시로만 저장) 45초 내 재등록 / 1시간 5건 초과 차단
--   · '카톡·텔레그램·오픈채팅' 같은 한글 홍보 문구는 SQL Editor에 한글을 입력할 수 없어
--     서버 검사에는 넣지 못했고, 화면(store/index.html의 RVW_LINK_RE)에서 먼저 거릅니다.
--   · source 값(verified/experience/kakao/none)과 기존 후기 19건은 건드리지 않습니다(관리자 구분용).
--   · 고객 화면에서는 source 배지(체험단·실구매자)를 그리지 않습니다(프론트에서 제거).

alter table public.product_reviews add column if not exists client_hash text;
create index if not exists product_reviews_client_hash_idx
  on public.product_reviews (client_hash, created_at desc);

drop function if exists public.submit_public_review(text, text, integer, text);

create or replace function public.submit_public_review(
  p_product_id text,
  p_nickname text,
  p_rating integer,
  p_content text,
  p_honey text default ''
) returns jsonb
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_pid text := btrim(coalesce(p_product_id, ''));
  v_nick text := btrim(coalesce(p_nickname, ''));
  v_text text := btrim(coalesce(p_content, ''));
  v_ip text := btrim(coalesce(split_part(
    coalesce(current_setting('request.headers', true), '{}')::jsonb ->> 'x-forwarded-for', '', 1), ''));
  v_hash text := case when v_ip = '' then null else md5('jwd-review:' || v_ip) end;
  v_err text;
  v_id uuid;
begin
  v_err := case
    when btrim(coalesce(p_honey, '')) <> '' then 'honeypot'
    when v_pid !~ '^[a-z0-9-]{2,40}$' then 'product'
    when v_nick = '' or char_length(v_nick) > 20 then 'nickname'
    when p_rating is null or p_rating < 1 or p_rating > 5 then 'rating'
    when char_length(v_text) < 5 then 'content_short'
    when char_length(v_text) > 500 then 'content_long'
    when v_text ~* '(https?://|www[.]|bit[.]ly|t[.]me|open[.]kakao|[a-z0-9-]+@[a-z0-9-]+[.][a-z]{2,}|[.](com|kr|net|co|me|ly|io|gl)([^a-z0-9]|$)|01[016789][-. ]?[0-9]{3,4}[-. ]?[0-9]{4})' then 'link'
    when v_text ~ '(.)\1{9,}' then 'spam'
    when exists (
      select 1 from public.product_reviews
      where content = v_text and created_at > now() - interval '30 minutes'
    ) then 'duplicate'
    when v_hash is not null and exists (
      select 1 from public.product_reviews
      where client_hash = v_hash and created_at > now() - interval '45 seconds'
    ) then 'slow'
    when v_hash is not null and (
      select count(*) from public.product_reviews
      where client_hash = v_hash and created_at > now() - interval '1 hour'
    ) >= 5 then 'slow'
    else null end;

  if v_err is not null then
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;

  insert into public.product_reviews
    (product_id, author_name, rating, content, source, status, approved_at, client_hash)
  values
    (v_pid, v_nick, p_rating, v_text, 'none', 'approved', now(), v_hash)
  returning id into v_id;

  return jsonb_build_object('ok', true, 'id', v_id, 'status', 'approved');
exception when others then
  return jsonb_build_object('ok', false, 'error', 'server', 'message', sqlerrm);
end $$;

grant execute on function public.submit_public_review(text, text, integer, text, text)
  to anon, authenticated;

notify pgrst, 'reload schema';
