# Supabase Edge Functions — 접월당 자사몰 서버 함수 소스

사이트(정적 페이지)와 별개로 Supabase 프로젝트 `jeopwoldang-shop`(`oxolhemvfmjabcxmxeuh`)에 배포해 쓰는 서버 함수의 원본을 둡니다.
시크릿(연동 키·API 키)은 여기에 두지 않고 Supabase 프로젝트 시크릿에만 넣습니다.

| 함수 | 하는 일 |
| --- | --- |
| `payapp-feedback` | 페이앱 결제 통보(feedbackurl) 수신 → 연동키·해시·금액 검증 → `결제완료` 전환 + 3일(72시간) 다운로드 권한 발급, 결제완료 확정 시 고객 이메일로 결제 확인 안내 메일(네이버 SMTP) 1회 · 알리고(ALIGO) 단문 SMS 1회 발송 |

## payapp-feedback

필수 시크릿: `PAYAPP_LINKKEY`, `PAYAPP_LINKVAL`, `PAYAPP_REQUESTKEY` (`PAYAPP_USERID` 기본값 `jeopwoldang`)

### 결제완료 안내 메일 (네이버 메일 SMTP)

시크릿: `MAIL_FROM`(예 `jeopwoldang@naver.com`), `SMTP_USER`(보통 `MAIL_FROM`과 같음), `SMTP_PASS`(네이버 **애플리케이션 비밀번호**)
선택: `MAIL_FROM_NAME`(기본 `접월당`), `SMTP_HOST`(기본 `smtp.naver.com`), `SMTP_PORT`(기본 `465`), `MAIL_TEST_TO`

- `MAIL_FROM`·`SMTP_USER`·`SMTP_PASS` 세 값이 모두 있어야 메일을 보냅니다. 없으면 결제 처리만 하고 조용히 건너뜁니다(`notify_skip_no_channel`).
- 네이버 SMTP는 **SSL 465(implicit TLS)** 만 사용합니다. 587(STARTTLS)·25는 이 클라이언트가 지원하지 않아 `smtp_port_needs_starttls`로 기록하고 실패합니다.
- 비밀번호는 네이버 로그인 비밀번호가 아니라 **ID → 보안설정 → 2단계 인증 → 애플리케이션 비밀번호**에서 발급한 값입니다(2단계 인증 필수).
- `MAIL_TEST_TO`를 넣으면 실제 고객 주소 대신 그 주소로만 보냅니다(연동 확인용). 확인 뒤에는 지웁니다.
- 메일: 제목 `[접월당] 결제가 확인되었습니다`, 본문에 주문번호·상품·결제금액·결제일시, 평균 6시간·최대 12시간 발송 안내, 카카오채널 `접월당` 문의 링크, 디지털 굿즈 주문이면 3일·파일별 10회 다운로드 안내.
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

### 알리고 발송 서버 IP 주의

알리고는 등록된 발송 서버 IP에서만 API 호출을 받습니다(등록하지 않으면 `result_code -101`).
Supabase Edge Functions는 고정 출발 IP가 없어(공식 문서: 고정 egress IP 미제공) 알리고 쪽에 등록할 IP가 없습니다.
그래서 실제 발송 전에 알리고 고객센터에 IP 제한 처리 방법을 확인하거나, 고정 IP를 가진 중계 서버를 두는 방식이 필요합니다.
