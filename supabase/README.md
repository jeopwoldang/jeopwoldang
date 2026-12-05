# Supabase Edge Functions — 접월당 자사몰 서버 함수 소스

사이트(정적 페이지)와 별개로 Supabase 프로젝트 `jeopwoldang-shop`(`oxolhemvfmjabcxmxeuh`)에 배포해 쓰는 서버 함수의 원본을 둡니다.
시크릿(연동 키·API 키)은 여기에 두지 않고 Supabase 프로젝트 시크릿에만 넣습니다.

| 함수 | 하는 일 |
| --- | --- |
| `payapp-feedback` | 페이앱 결제 통보(feedbackurl) 수신 → 연동키·해시·금액 검증 → `결제완료` 전환 + 3일(72시간) 다운로드 권한 발급, 결제완료 확정 시 고객 이메일로 결제 확인 안내 메일(네이버 SMTP) 1회 · 알리고(ALIGO) 단문 SMS 1회 발송. **관리자 입금확인(JSON + 관리자 JWT)도 같은 함수가 처리** — 무통장 주문을 `입금확인`으로 바꾸며 같은 확인 메일을 1회 발송 |
| `order-download` | 3일 다운로드(디지털 굿즈) 서명 URL 발급 |
| `analysis-mail` | 관리자센터 「📧 분석지 메일 발송」 — 분석지 PDF를 비공개 버킷(`analysis-pdf`)에 올리고, **첨부 없이** 7일 열람 링크만 담은 카드형 메일을 네이버 SMTP로 발송. 열람 링크(`store/analysis.html?d=…`)는 만료를 검사한 뒤 짧은 Signed URL로 PDF를 열어 줍니다 |

## 분석지 메일 (`analysis-mail`)

관리자센터(`store/admin.html`)의 **📧 분석지 메일 발송** 화면이 이 함수를 부릅니다. 열람 페이지는 `store/analysis.html`입니다.

```http
POST https://oxolhemvfmjabcxmxeuh.supabase.co/functions/v1/analysis-mail
Content-Type: application/json
Authorization: Bearer <관리자 Supabase Auth access_token>
apikey: <anon key>

{ "action": "send", "name": "양은아", "email": "buyer@example.com",
  "product": "2027 정미년 신년운세", "greeting": "", "guide": "...",
  "storage_path": "analysis/20261205/1a2b3c4d5e6f7a8b.pdf", "file_name": "양은아_신년운세.pdf", "test": false }
```

| action | 인증 | 하는 일 |
| --- | --- | --- |
| `upload-url` | 관리자 | `{ file_name }` → `{ path, upload_url, expires_in }`. 브라우저가 그 주소로 PDF를 `PUT` 합니다(버킷은 비공개, 정책 없이 서명 URL로만 업로드) |
| `preview` | 관리자 | `{ name, product, greeting, guide }` → `{ subject, html, text }` (발송 안 함). 관리자 화면 미리보기가 이 값을 그대로 씁니다 |
| `send` | 관리자 | `analysis_docs`에 7일 토큰 기록 → 메일 발송 → 결과 `{ link, expires_at, mail, reason }` |
| `list` | 관리자 | 최근 40건 발송 기록(열람 횟수·링크 토큰 포함) |
| `view` | 공개 | `{ d: "<토큰>" }` → 만료 검사 후 15분짜리 Signed URL `{ url, download_url, expires_at }`. 열람할 때마다 `open_count`가 늘어납니다 |

- **인증**: `payapp-feedback`과 같은 방식 — `/auth/v1/user`로 토큰을 검증하고 이메일이 `ADMIN_EMAIL`(기본 `jeopwoldang@naver.com`)인 경우만 관리자 action을 허용합니다. `verify_jwt`는 `false`(고객의 열람 요청을 받아야 하므로)이고, 관리자 action은 함수 안에서 직접 검사합니다.
- **메일**: 제목 `[접월당] {이름}님의 {상품} 분석지가 도착했습니다`(반려동물은 `반려동물 사주 분석지`). 본문은 배너 이미지(`store/assets/mail_banner.jpg`) + `접월당` 배지 + `접월당 蝶月堂 · 1:1 맞춤 {상품}` + `{이름}님의 사주 풀이가 도착했습니다.` + 인사말 + (체크 시) 회색 `[후기 작성 가이드라인]` 박스 + 검은 `내 사주 분석지 열어보기` 버튼 + 7일 안내 + 푸터. **PDF는 첨부하지 않습니다.**
- **테스트**: `test: true`면 제목 앞에 `[테스트]`가 붙습니다. 관리자센터는 받는 분 주소가 관리자 본인 주소일 때 자동으로 이 값을 켭니다.
- **보관·정리**: 토큰은 `expires_at`(발송 + 7일)까지 유효하고, 발송할 때마다 `analysis/<YYYYMMDD>/` 폴더 중 7일이 지난 것을 Storage에서 지웁니다. 파일이 지워져도 기록(`analysis_docs`)은 남습니다.
- **테이블**: `public.analysis_docs`(토큰·이름·이메일·상품·파일·만료·발송결과·열람 횟수). RLS 켜고 `anon`·`authenticated` 권한은 회수, `service_role`만 SELECT·INSERT·UPDATE — 함수(서비스 롤)만 읽고 씁니다.
- **시크릿**: `payapp-feedback`과 같은 `MAIL_FROM`·`SMTP_USER`·`SMTP_PASS`(+`MAIL_FROM_NAME`·`SMTP_HOST`·`SMTP_PORT`·`MAIL_TEST_TO`·`ADMIN_EMAIL`).

### 로컬 검증

```sh
deno run --allow-net --allow-env --allow-read --allow-write supabase/tests/analysis-mail.harness.ts
```

가짜 Supabase REST·Storage·Auth와 가짜 SMTP로 관리자 인증(401)·미리보기 문구·업로드 경로·발송(첨부 없음·링크 삽입)·`[테스트]` 제목·오류 경로(SMTP 실패·없는 파일)·만료 410·열람 횟수·7일 지난 파일 정리까지 60개 항목을 확인합니다.

## 관리자 입금확인 (무통장)

관리자센터(`store/admin.html`)에서 주문 상세의 `입금확인`을 누르면 이 함수를 관리자 JWT로 호출합니다.

```http
POST https://oxolhemvfmjabcxmxeuh.supabase.co/functions/v1/payapp-feedback
Content-Type: application/json
Authorization: Bearer <관리자 Supabase Auth access_token>
apikey: <anon key>

{ "action": "confirm_deposit", "order_id": "JWD-20261202-1234" }
```

- **인증**: `/auth/v1/user`로 토큰을 검증하고 **이메일이 `ADMIN_EMAIL`(기본 `jeopwoldang@naver.com`)과 같은 경우에만** 처리합니다. 그 밖에는 `401`. 자동화용으로 서비스 롤 키를 Bearer로 보내도 같은 권한으로 인정합니다.
- **처리**: `status='입금확인'` + `history` 추가 + `paid_at`(입금 확인 시각) 기록. 디지털 굿즈 주문이면 결제완료와 같이 3일(72시간)·파일마다 10회 다운로드를 엽니다.
- **메일 1회**: 발송 자격은 `paid_at`이 비어 있는 **첫 처리 한 번**입니다(`PATCH orders?id=…&paid_at=is.null` 조건부 UPDATE — 더블클릭·동시 호출에도 1통). 이미 `paid_at`이 있는 주문(카드 결제)·이미 확인한 주문은 상태만 바꾸고 메일을 다시 보내지 않습니다.
- **다시 보내기**: `{ "action": "confirm_deposit", "order_id": "…", "resend": true }` — 상태·이력은 그대로 두고 메일만 다시 발송합니다(관리자센터 「확인 메일 다시 보내기」 버튼).
- **응답**: `{ ok, order_id, status, mail: 'sent' | 'skipped' | 'failed', reason, download }`. `reason`은 `no_email`(고객 이메일 없음)·`already_confirmed`·SMTP 오류 코드입니다.
- **로그**: `payapp_feedback_log`에 `admin_confirmed`·`admin_skip_dup`·`admin_skip_canceled`·`admin_auth_fail`·`mail_sent`·`mail_fail`(raw.channel = `admin`/`admin_resend`)로 남습니다.
- 메일 본문은 페이앱 결제완료 메일과 같고, 결제일시 줄만 `입금확인일시`로 표기합니다.

### 서버/스크립트에서 바로 호출하기 (루나)

관리자센터에 로그인한 브라우저 세션의 access token을 그대로 쓰거나, `POST /auth/v1/token?grant_type=password`로 받은 토큰을 Bearer로 넣으면 됩니다.

```sh
curl -s -X POST "https://oxolhemvfmjabcxmxeuh.supabase.co/functions/v1/payapp-feedback" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"confirm_deposit","order_id":"JWD-20261202-1234"}'
```

## payapp-feedback

필수 시크릿: `PAYAPP_LINKKEY`, `PAYAPP_LINKVAL`, `PAYAPP_REQUESTKEY` (`PAYAPP_USERID` 기본값 `jeopwoldang`)
선택: `ADMIN_EMAIL`(관리자 입금확인을 허용할 로그인 이메일, 기본 `jeopwoldang@naver.com`)

### 결제완료 안내 메일 (네이버 메일 SMTP)

시크릿: `MAIL_FROM`(예 `jeopwoldang@naver.com`), `SMTP_USER`(보통 `MAIL_FROM`과 같음), `SMTP_PASS`(네이버 **애플리케이션 비밀번호**)
선택: `MAIL_FROM_NAME`(기본 `접월당`), `SMTP_HOST`(기본 `smtp.naver.com`), `SMTP_PORT`(기본 `465`), `MAIL_TEST_TO`

- `MAIL_FROM`·`SMTP_USER`·`SMTP_PASS` 세 값이 모두 있어야 메일을 보냅니다. 없으면 결제 처리만 하고 조용히 건너뜁니다(`notify_skip_no_channel`).
- 네이버 SMTP는 **SSL 465(implicit TLS)** 만 사용합니다. 587(STARTTLS)·25는 이 클라이언트가 지원하지 않아 `smtp_port_needs_starttls`로 기록하고 실패합니다.
- 비밀번호는 네이버 로그인 비밀번호가 아니라 **ID → 보안설정 → 2단계 인증 → 애플리케이션 비밀번호**에서 발급한 값입니다(2단계 인증 필수).
- `MAIL_TEST_TO`를 넣으면 실제 고객 주소 대신 그 주소로만 보냅니다(연동 확인용). 확인 뒤에는 지웁니다.
- 메일: 제목 `[접월당] 결제가 확인되었습니다`, 인사 뒤 안내 박스에 `접월당을 찾아주셔서 감사합니다.` / `소중한 결제 확인이 정상적으로 완료되었습니다.` / `보내주신 생년월일시를 바탕으로 사주 흐름을 꼼꼼히 살피고, 정성스럽게 해석하여 보기 좋은 맞춤 분석지로 만들어 보내드리겠습니다.`, 이어서 주문번호·상품·결제금액·결제일시, 평균 6시간·최대 12시간(2인 분석은 평균 12시간·최대 24시간) 발송 안내, 카카오채널 `접월당` 문의 링크, 디지털 굿즈 주문이면 3일·파일별 10회 다운로드 안내.
- 같은 결제 통보가 여러 번 와도 `paid_at`을 처음 여는 호출 한 번만 보냅니다. 결과는 `payapp_feedback_log`에 `mail_sent`·`mail_fail`·`mail_skip_no_email`·`notify_skip_dup`·`notify_skip_no_channel`로 남습니다.
- 메일 발송이 실패해도 결제 확인·다운로드 토큰 발급·페이앱 응답(SUCCESS)에는 영향이 없습니다.

### 알리고 단문 SMS

선택 시크릿: `ALIGO_API_KEY`, `ALIGO_USER_ID`, `ALIGO_SENDER`, `ALIGO_TESTMODE`

- `ALIGO_*` 세 값이 모두 있어야 문자를 보냅니다. 하나라도 비어 있으면 결제 처리만 하고 문자는 조용히 건너뜁니다.
- `ALIGO_SENDER`는 알리고에 **미리 등록한 발신번호**(숫자만), `ALIGO_TESTMODE=Y`면 실제 발송·과금 없이 연동만 확인합니다.
- 문자 문구: `[접월당] 결제 확인됐습니다. 정성껏 분석해 예쁜 분석지로 보내드릴게요!` (40자 · EUC-KR 69byte, 단문 한도 45자/90byte 이내)
- 같은 결제 통보가 여러 번 와도 `paid_at`을 처음 여는 호출 한 번만 문자를 보냅니다. 발송 결과는 `payapp_feedback_log`에 `sms_sent`·`sms_fail`·`sms_skip_dup`·`sms_skip_no_phone`으로 남습니다.
- 문자 발송이 실패해도 결제 처리와 페이앱 응답(SUCCESS)에는 영향이 없습니다.

### 배포

Management API(계정 액세스 토큰, Edge Functions 권한)로 배포합니다. `verify_jwt`는 `false`여야 페이앱이 호출할 수 있습니다.

```sh
curl -s -X PATCH "https://api.supabase.com/v1/projects/oxolhemvfmjabcxmxeuh/functions/payapp-feedback" \
  -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d "$(python3 -c 'import json;print(json.dumps({"body":open("supabase/functions/payapp-feedback/index.ts",encoding="utf-8").read(),"verify_jwt":False}))')"
```

### 로컬 검증

실제 소스를 그대로 불러와 가짜 Supabase REST·가짜 SMTP(SSL)로 돌리는 하네스가 있습니다.

```sh
deno run --allow-net --allow-env --allow-read --allow-write supabase/tests/admin-confirm-mail.harness.ts
```

관리자 인증(401)·입금확인·메일 1통·재클릭 시 중복 없음·경합·이메일 없음·SMTP 실패·취소 주문·디지털 굿즈 3일·resend·페이앱 웹훅 회귀까지 47개 항목을 확인합니다.

### 알리고 발송 서버 IP 주의

알리고는 등록된 발송 서버 IP에서만 API 호출을 받습니다(등록하지 않으면 `result_code -101`).
Supabase Edge Functions는 고정 출발 IP가 없어(공식 문서: 고정 egress IP 미제공) 알리고 쪽에 등록할 IP가 없습니다.
그래서 실제 발송 전에 알리고 고객센터에 IP 제한 처리 방법을 확인하거나, 고정 IP를 가진 중계 서버를 두는 방식이 필요합니다.
