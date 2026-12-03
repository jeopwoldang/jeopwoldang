// 접월당 蝶月堂 — 페이앱 결제 통보(feedbackurl) 수신 + 관리자 입금확인 Edge Function
//
// [1] 페이앱 서버 → POST(x-www-form-urlencoded)
//   userid · linkkey · linkval · hash · 결제금액을 모두 대조한 뒤에만
//   주문을 '결제완료'로 바꾸고 3일(72시간) 다운로드 권한을 발급합니다.
//   결제완료가 처음 확정될 때 고객 이메일로 안내 메일(네이버 SMTP)과
//   알리고(Aligo) 단문 SMS를 각각 한 번 보냅니다.
//
// [2] 관리자센터(store/admin.html) → POST(application/json) + Authorization: Bearer <관리자 Supabase Auth JWT>
//   무통장(계좌이체) 주문을 '입금대기'에서 '입금확인'으로 바꾸면서
//   결제완료와 같은 확인 메일을 고객에게 1회 보냅니다.
//   body: { action: "confirm_deposit", order_id: "JWD-...", resend?: true }
//   · 관리자 이메일(ADMIN_EMAIL, 기본 jeopwoldang@naver.com)로 로그인한 JWT만 통과합니다.
//   · 발송 자격은 paid_at(입금 확인 시각)이 비어 있는 첫 처리 한 번 — 동시 호출에도 1회만 나갑니다.
//   · resend:true 는 메일만 다시 보냅니다(상태·이력은 그대로).
//
// 필요한 시크릿: PAYAPP_LINKKEY, PAYAPP_LINKVAL, PAYAPP_REQUESTKEY (PAYAPP_USERID는 선택)
// 선택 시크릿: MAIL_FROM, MAIL_FROM_NAME, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_TEST_TO
//   · 네이버 메일 SMTP는 SSL 포트 465만 씁니다. MAIL_FROM·SMTP_USER·SMTP_PASS가 모두 있어야 메일을 보냅니다.
//   · SMTP_PASS는 네이버 '애플리케이션 비밀번호'입니다(로그인 비밀번호 아님).
//   · MAIL_TEST_TO를 넣으면 고객 주소 대신 그 주소로만 보냅니다(연동 확인용).
// 선택 시크릿: ALIGO_API_KEY, ALIGO_USER_ID, ALIGO_SENDER, ALIGO_TESTMODE
//   · ALIGO 세 값이 모두 있어야 문자를 보냅니다. 하나라도 비어 있으면 조용히 건너뜁니다.
//   · ALIGO_SENDER는 알리고에 미리 등록한 발신번호(숫자만), ALIGO_TESTMODE=Y면 실제 발송·과금 없이 연동만 확인합니다.
// 응답은 반드시 HTTP 200 + 본문 'SUCCESS' (아니면 페이앱이 실패로 봅니다)

const PAYAPP_USERID = Deno.env.get("PAYAPP_USERID") ?? "jeopwoldang";
const LINKKEY = Deno.env.get("PAYAPP_LINKKEY") ?? "";
const LINKVAL = Deno.env.get("PAYAPP_LINKVAL") ?? "";
const REQUESTKEY = Deno.env.get("PAYAPP_REQUESTKEY") ?? "";
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const DL_DAYS = 3;
const DL_MAX = 10;

/* ---------- 결제완료 안내 메일 (네이버 SMTP) ---------- */
const MAIL_FROM = (Deno.env.get("MAIL_FROM") ?? "").trim();               // 예: jeopwoldang@naver.com
const MAIL_FROM_NAME = (Deno.env.get("MAIL_FROM_NAME") ?? "접월당").trim();
const SMTP_HOST = (Deno.env.get("SMTP_HOST") ?? "smtp.naver.com").trim();
const SMTP_PORT = Number((Deno.env.get("SMTP_PORT") ?? "465").trim()) || 465;
const SMTP_USER = (Deno.env.get("SMTP_USER") ?? MAIL_FROM).trim();
const SMTP_PASS = (Deno.env.get("SMTP_PASS") ?? "").trim();               // 네이버 애플리케이션 비밀번호
const MAIL_TEST_TO = (Deno.env.get("MAIL_TEST_TO") ?? "").trim();         // 테스트: 모든 수신자를 이 주소로
const ADMIN_EMAIL = (Deno.env.get("ADMIN_EMAIL") ?? "jeopwoldang@naver.com").trim().toLowerCase();
const SB_ANON = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();          // 관리자 JWT 검증(/auth/v1/user)용
const EHLO_NAME = "jeopwoldang.com";
const SITE_URL = "https://jeopwoldang.com";
const STORE_URL = "https://jeopwoldang.com/store/";
const KAKAO_URL = "https://pf.kakao.com/_ubiBX";
const mailReady = !!(MAIL_FROM && SMTP_USER && SMTP_PASS);

/* ---------- 알리고 단문 SMS (결제완료 안내) ---------- */
const ALIGO_KEY = Deno.env.get("ALIGO_API_KEY") ?? "";
const ALIGO_USER = Deno.env.get("ALIGO_USER_ID") ?? "";
const ALIGO_SENDER = (Deno.env.get("ALIGO_SENDER") ?? "").replace(/[^0-9]/g, "");
const ALIGO_TESTMODE = (Deno.env.get("ALIGO_TESTMODE") ?? "").toUpperCase() === "Y" ? "Y" : "";
const ALIGO_URL = "https://apis.aligo.in/send/";
const SMS_TEXT = "[접월당] 결제 확인됐습니다. 정성껏 분석해 예쁜 분석지로 보내드릴게요!";
const SMS_MAX_BYTES = 90;   // 단문(SMS) 한도 — EUC-KR 기준 90byte
const SMS_MAX_CHARS = 45;   // 알리고 단문 기준 45자
const smsReady = !!(ALIGO_KEY && ALIGO_USER && ALIGO_SENDER);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function text(body: string, status = 200) {
  return new Response(body, { status, headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8" } });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
}

async function sha256hex(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(SB_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: SR,
      Authorization: "Bearer " + SR,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const txt = await res.text();
  let data: unknown = null;
  try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
  return { ok: res.ok, status: res.status, data };
}

function token() {
  const a = new Uint8Array(18);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function log(row: Record<string, unknown>) {
  try {
    await sb("payapp_feedback_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) });
  } catch { /* 로그 실패는 결제 처리에 영향 없음 */ }
}

/* EUC-KR 기준 바이트 수 — 통신사 단문 판정과 같은 기준으로 셉니다.
   (한글·한자 등 2바이트, ASCII 1바이트. EUC-KR에 없는 문자는 2바이트로 넉넉히 계산) */
function eucKrBytes(s: string) {
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    n += cp < 0x80 ? 1 : 2;
  }
  return n;
}

/* 구매자 연락처 정리 — 숫자만 남기고 국내 휴대폰 형태로 맞춥니다. */
function normalizePhone(v: unknown) {
  let d = String(v ?? "").replace(/[^0-9]/g, "");
  if (!d) return "";
  if (d.startsWith("0082")) d = d.slice(4);
  if (d.startsWith("82") && d.length >= 11) d = "0" + d.slice(2);
  if (d.length === 10 && d.startsWith("10")) d = "0" + d;
  return d.length >= 10 && d.length <= 11 ? d : "";
}

type AligoResult = {
  ok: boolean;
  http: number;
  result_code: string | number | null;
  message: string;
  msg_type: string | null;
  success_cnt: number;
};

async function sendAligo(receiver: string): Promise<AligoResult> {
  const form = new URLSearchParams({
    key: ALIGO_KEY,
    user_id: ALIGO_USER,
    sender: ALIGO_SENDER,
    receiver,
    msg: SMS_TEXT,
    msg_type: "SMS",           // 90byte를 넘지 않아도 단문으로 고정 (장문 과금 방지)
  });
  if (ALIGO_TESTMODE) form.set("testmode_yn", ALIGO_TESTMODE);
  const res = await fetch(ALIGO_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: form.toString(),
    signal: AbortSignal.timeout(8000),
  });
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw: raw.slice(0, 300) }; }
  const successCnt = Number(data.success_cnt ?? 0);
  return {
    ok: res.ok && String(data.result_code ?? "") === "1" && successCnt >= 1,
    http: res.status,
    result_code: (data.result_code as string | number | undefined) ?? null,
    message: String(data.message ?? (data.raw ?? "")).slice(0, 200),
    msg_type: (data.msg_type as string | undefined) ?? null,
    success_cnt: successCnt,
  };
}

/* 결제완료 안내 문자 — 실패해도 결제·응답에는 영향 없음.
   발송 자격(같은 주문에 여러 번 통보가 와도 한 번)은 부르는 쪽에서 paid_at 으로 먼저 잡습니다. */
async function notifyPaidSms(order: Record<string, unknown>, orderId: string, recvphone: string, mulNo: string) {
  const base = { order_id: orderId, pay_state: 4, mul_no: mulNo || null };

  if (eucKrBytes(SMS_TEXT) > SMS_MAX_BYTES || [...SMS_TEXT].length > SMS_MAX_CHARS) {
    await log({ ...base, result: "sms_skip_too_long", raw: { bytes: eucKrBytes(SMS_TEXT), chars: [...SMS_TEXT].length } });
    return;
  }

  const customer = (order.customer ?? {}) as Record<string, unknown>;
  const to = normalizePhone(recvphone) || normalizePhone(customer.phone);
  if (!to) {
    await log({ ...base, result: "sms_skip_no_phone", raw: { had_recvphone: !!recvphone, had_customer_phone: !!customer.phone } });
    return;
  }

  try {
    const r = await sendAligo(to);
    await log({
      ...base,
      result: r.ok ? "sms_sent" : "sms_fail",
      raw: {
        to_tail: to.slice(-4),
        aligo: { http: r.http, result_code: r.result_code, message: r.message, msg_type: r.msg_type, success_cnt: r.success_cnt },
      },
    });
  } catch (e) {
    await log({ ...base, result: "sms_fail", raw: { to_tail: to.slice(-4), error: String((e as Error)?.message ?? e).slice(0, 200) } });
  }
}

/* ================= 메일 ================= */

function b64(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function b64text(s: string) {
  return b64(new TextEncoder().encode(s));
}
/* 한글 제목·이름은 RFC 2047 인코딩, ASCII는 그대로 */
function encodeHeader(s: string) {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(s) ? s : "=?UTF-8?B?" + b64text(s) + "?=";
}
/* base64 본문은 76자에서 줄바꿈 (SMTP 998자 제한·가독성) */
function b64wrap(s: string) {
  return s.replace(/(.{76})/g, "$1\r\n");
}
function esc(v: unknown) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function won(v: unknown) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("ko-KR") + "원" : "";
}
function kstStamp(iso: string) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const k = new Date(d.getTime() + 9 * 3600000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())} (KST)`;
}
function mailDate(d: Date) {
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
  const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${day}, ${p(d.getUTCDate())} ${mon} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}
function validEmail(v: unknown) {
  const s = String(v ?? "").trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s : "";
}

/* 디지털 굿즈(배경화면·다이어리)는 결제 직후 사이트에서 내려받습니다 */
function isDigitalItem(id: unknown) {
  return /^wall-|^diary-/.test(String(id ?? ""));
}

type MailOrder = {
  id: string;
  customerName: string;
  items: { label: string }[];
  total: number;
  paidAt: string;
  paidLabel: string;
  hasDigital: boolean;
};

function itemLines(order: Record<string, unknown>) {
  const items = Array.isArray(order.items) ? order.items as Record<string, unknown>[] : [];
  return items.map((it) => {
    const name = String(it.name ?? "").trim();
    const opt = String(it.option ?? "").trim();
    const qty = Number(it.qty ?? 1) || 1;
    const label = [name || "상품", opt ? `(${opt})` : "", qty > 1 ? `${qty}개` : ""].filter(Boolean).join(" ");
    const gifts = Array.isArray(it.gifts) ? it.gifts as unknown[] : [];
    // 사은품(개운 배경화면)이 붙은 주문도 다운로드 안내가 필요합니다
    const gift = !!(it.gift || gifts.length);
    return { label, id: String(it.id ?? ""), gift };
  });
}

/* 다운로드 대상 주문인지 — 기성 파일 ID 또는 사은품 동봉 */
function hasDigitalGoods(order: Record<string, unknown>) {
  return itemLines(order).some((i) => i.gift || isDigitalItem(i.id));
}

/* 고객 호칭 — 이름 끝이 '님'이면 한 번만 붙입니다 */
function honorific(name: string) {
  const n = name.trim();
  if (!n) return "고객님";
  return n.endsWith("님") ? n : n + "님";
}

function buildMail(order: Record<string, unknown>, mo: MailOrder, toAddr: string) {
  const subject = "[접월당] 결제가 확인되었습니다";
  const items = mo.items.map((i) => i.label);
  const digital = mo.hasDigital;

  const preview = "결제 확인이 정상적으로 완료되었습니다. 평균 6시간, 최대 12시간(2인 분석은 평균 12시간, 최대 24시간) 안에 분석지를 보내드립니다.";
  const line = (k: string, v: string) =>
    `<tr><td style="padding:7px 0;color:#7a6f86;font-size:13px;white-space:nowrap;vertical-align:top;width:86px">${esc(k)}</td>` +
    `<td style="padding:7px 0;color:#2b2438;font-size:14px;line-height:1.55">${v}</td></tr>`;

  const itemHtml = items.map((l) =>
    `<div style="padding:3px 0;color:#2b2438;font-size:14px;line-height:1.55">· ${esc(l)}</div>`
  ).join("");

  const digitalHtml = digital ? `
        <div style="margin:22px 0 0;padding:16px 18px;background:#f6f1e7;border-radius:10px">
          <div style="font-size:13px;font-weight:700;color:#4a3b62;margin-bottom:6px">디지털 굿즈 다운로드</div>
          <div style="font-size:13px;line-height:1.7;color:#4a4356">
            스토어 아래쪽 <b>「다운로드」</b>에서 <b>주문번호</b>와 <b>연락처 뒤 4자리</b>를 입력하시면
            결제 후 3일 동안 내려받으실 수 있습니다. (파일마다 최대 10회)
          </div>
          <div style="margin-top:12px">
            <a href="${STORE_URL}" style="display:inline-block;padding:9px 16px;background:#2a2036;color:#f3e6c9;text-decoration:none;border-radius:8px;font-size:13px">다운로드 하러 가기</a>
          </div>
        </div>` : "";

  const html = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f1eae0;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f1eae0">
<tr><td align="center" style="padding:26px 12px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#fffdf9;border:1px solid #e6dbc6;border-radius:14px;overflow:hidden">
    <tr><td style="background:#2a2036;padding:22px 26px">
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:19px;font-weight:700;color:#f3e6c9;letter-spacing:2px">접월당</div>
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:11px;color:#bda6d9;letter-spacing:3px;margin-top:3px">蝶月堂 · 사주명리 상담소</div>
    </td></tr>
    <tr><td style="padding:26px 26px 8px">
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:20px;font-weight:700;color:#2b2438;line-height:1.4">결제가 확인되었습니다</div>
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:14px;color:#5c5368;margin-top:10px;line-height:1.7">${esc(honorific(mo.customerName))}, 안녕하세요.</div>
      <div style="margin-top:18px;padding:16px 18px;background:#faf5ea;border-left:3px solid #b8925a;border-radius:6px;font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:14px;color:#3a3048;line-height:1.8">
        접월당을 찾아주셔서 감사합니다.<br>
        소중한 결제 확인이 정상적으로 완료되었습니다.<br>
        보내주신 생년월일시를 바탕으로 사주 흐름을 꼼꼼히 살피고, 정성스럽게 해석하여 보기 좋은 맞춤 분석지로 만들어 보내드리겠습니다.
      </div>
    </td></tr>
    <tr><td style="padding:18px 26px 0">
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:12px;font-weight:700;color:#8a7f96;letter-spacing:1px;margin-bottom:8px">주문 정보</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;border-top:1px solid #ece3d3;border-bottom:1px solid #ece3d3;padding:6px 0">
        ${line("주문번호", esc(mo.id))}
        ${line("주문 상품", itemHtml || esc(items.join(", ")))}
        ${line("결제금액", `<b>${esc(won(mo.total))}</b>`)}
        ${line(mo.paidLabel, esc(kstStamp(mo.paidAt)))}
      </table>
    </td></tr>
    <tr><td style="padding:22px 26px 0">
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:12px;font-weight:700;color:#8a7f96;letter-spacing:1px;margin-bottom:8px">발송 안내</div>
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:14px;color:#3a3048;line-height:1.8">
        분석지는 결제 후 <b>평균 6시간, 최대 12시간</b>(두 분 명식을 함께 보는 2인 분석은 <b>평균 12시간, 최대 24시간</b>) 안에 작성해 <b>${esc(toAddr)}</b>으로 보내드립니다.<br>
        주문번호를 잊으셨거나 받으신 파일의 재발송이 필요하시면 카카오채널 ‘접월당’으로 주문자 성함과 연락처를 함께 남겨 주세요.
      </div>${digitalHtml}
    </td></tr>
    <tr><td style="padding:22px 26px 26px">
      <a href="${KAKAO_URL}" style="display:inline-block;padding:12px 20px;background:#b8925a;color:#231b2e;text-decoration:none;border-radius:9px;font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:14px;font-weight:700">카카오채널 ‘접월당’ 문의하기</a>
    </td></tr>
    <tr><td style="background:#faf6ee;border-top:1px solid #ece3d3;padding:18px 26px">
      <div style="font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;font-size:12px;color:#8a7f96;line-height:1.8">
        접월당 · <a href="${SITE_URL}" style="color:#6b4f86;text-decoration:none">jeopwoldang.com</a><br>
        본 메일은 결제 확인 안내로 자동 발송되었습니다. 회신 대신 카카오채널 또는 jeopwoldang@naver.com 으로 문의해 주세요.
      </div>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

  const textBody = [
    `${honorific(mo.customerName)}, 안녕하세요.`,
    "",
    "접월당을 찾아주셔서 감사합니다.",
    "소중한 결제 확인이 정상적으로 완료되었습니다.",
    "보내주신 생년월일시를 바탕으로 사주 흐름을 꼼꼼히 살피고, 정성스럽게 해석하여 보기 좋은 맞춤 분석지로 만들어 보내드리겠습니다.",
    "",
    "[주문 정보]",
    `· 주문번호: ${mo.id}`,
    ...items.map((l) => `· 상품: ${l}`),
    `· 결제금액: ${won(mo.total)}`,
    `· ${mo.paidLabel}: ${kstStamp(mo.paidAt)}`,
    "",
    "[발송 안내]",
    `분석지는 결제 후 평균 6시간, 최대 12시간(2인 분석은 평균 12시간, 최대 24시간) 안에 작성해 ${toAddr} 으로 보내드립니다.`,
    "주문번호를 잊으셨거나 받으신 파일의 재발송이 필요하시면 카카오채널 '접월당'으로 주문자 성함과 연락처를 함께 남겨 주세요.",
  ].join("\n") + (digital
    ? "\n\n[디지털 굿즈 다운로드]\n" +
      `스토어 아래쪽 '다운로드'에서 주문번호와 연락처 뒤 4자리를 입력하시면 결제 후 3일 동안 내려받으실 수 있습니다. (파일마다 최대 10회)\n${STORE_URL}`
    : "") +
    `\n\n카카오채널 '접월당': ${KAKAO_URL}\n사이트: ${SITE_URL}\n\n본 메일은 결제 확인 안내로 자동 발송되었습니다.`;

  return { subject, html, text: textBody };
}

/* 최소 SMTP 클라이언트 — 네이버 메일은 SSL 465(implicit TLS)만 사용합니다.
   외부 라이브러리 없이 EHLO → AUTH LOGIN → MAIL FROM → RCPT TO → DATA 순으로 말합니다. */
type SmtpReply = { code: number; text: string };

function smtpSession(conn: Deno.Conn, hostname: string) {
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buf = "";
  const lines: string[] = [];
  let closed = false;
  const pump = (async () => {
    const b = new Uint8Array(4096);
    try {
      while (!closed) {
        const n = await conn.read(b);
        if (n === null || n === 0) break;
        buf += dec.decode(b.subarray(0, n));
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          lines.push(buf.slice(0, idx + 1).replace(/\r?\n$/, ""));
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
        }
      }
    } catch { /* 연결 종료 */ }
    closed = true;
  })();

  const nextLine = async (deadline: number): Promise<string | null> => {
    while (Date.now() < deadline) {
      if (lines.length) return lines.shift() as string;
      if (closed) return null;
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  };

  const readReply = async (ms = 12000): Promise<SmtpReply> => {
    const deadline = Date.now() + ms;
    const got: string[] = [];
    while (true) {
      const l = await nextLine(deadline);
      if (l === null) throw new Error("smtp_timeout");
      got.push(l);
      if (/^\d{3} /.test(l)) break;          // "250 ..." = 마지막 줄
      if (!/^\d{3}-/.test(l)) break;         // 예상 밖 형식
    }
    const last = got[got.length - 1] ?? "";
    return { code: Number(last.slice(0, 3)) || 0, text: got.join("\n") };
  };

  const write = (data: string) => conn.write(enc.encode(data));
  const cmd = async (line: string, ms = 12000) => {
    await write(line + "\r\n");
    return readReply(ms);
  };
  const close = () => {
    closed = true;
    try { conn.close(); } catch { /* ignore */ }
    void pump;
  };
  void hostname;
  return { readReply, write, cmd, close };
}

async function smtpSend(to: string, subject: string, textBody: string, htmlBody: string) {
  // 이 클라이언트는 SSL(implicit TLS)만 말합니다. STARTTLS 전용 포트는 명확히 알리고 멈춥니다.
  if (SMTP_PORT === 25 || SMTP_PORT === 587) throw new Error("smtp_port_needs_starttls:" + SMTP_PORT);
  const conn = await Deno.connectTls({ hostname: SMTP_HOST, port: SMTP_PORT });
  const s = smtpSession(conn, SMTP_HOST);
  try {
    const greet = await s.readReply(10000);
    if (greet.code !== 220) throw new Error(`greeting_${greet.code}`);
    const ehlo = await s.cmd(`EHLO ${EHLO_NAME}`, 10000);
    if (ehlo.code !== 250) throw new Error(`ehlo_${ehlo.code}`);
    const a1 = await s.cmd("AUTH LOGIN", 10000);
    if (a1.code !== 334) throw new Error(`auth_start_${a1.code}`);
    const a2 = await s.cmd(b64text(SMTP_USER), 10000);
    if (a2.code !== 334) throw new Error(`auth_user_${a2.code}`);
    const a3 = await s.cmd(b64text(SMTP_PASS), 10000);
    if (a3.code !== 235) throw new Error(`auth_${a3.code}`);
    const mf = await s.cmd(`MAIL FROM:<${MAIL_FROM}>`, 10000);
    if (mf.code !== 250) throw new Error(`mail_from_${mf.code}`);
    const rt = await s.cmd(`RCPT TO:<${to}>`, 10000);
    if (rt.code !== 250 && rt.code !== 251) throw new Error(`rcpt_${rt.code}`);
    const d = await s.cmd("DATA", 10000);
    if (d.code !== 354) throw new Error(`data_${d.code}`);

    const boundary = "jwd-" + token().slice(0, 16);
    const msgId = `<${token()}@jeopwoldang.com>`;
    const headers = [
      `Date: ${mailDate(new Date())}`,
      `From: ${encodeHeader(MAIL_FROM_NAME)} <${MAIL_FROM}>`,
      `To: <${to}>`,
      `Reply-To: ${MAIL_FROM}`,
      `Subject: ${encodeHeader(subject)}`,
      `Message-ID: ${msgId}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "Auto-Submitted: auto-generated",
      "X-Mailer: jeopwoldang-shop",
    ].join("\r\n");
    const body = [
      "",
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      b64wrap(b64text(textBody)),
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      b64wrap(b64text(htmlBody)),
      `--${boundary}--`,
      "",
    ].join("\r\n");
    // 본문은 base64라 '.'으로 시작하는 줄이 없지만, 규칙대로 점 찍기(dot-stuffing)를 적용합니다.
    const message = (headers + "\r\n" + body).replace(/\r\n\./g, "\r\n..");
    await s.write(message + "\r\n.\r\n");
    const fin = await s.readReply(25000);
    if (fin.code !== 250) throw new Error(`end_${fin.code}`);
    try { await s.cmd("QUIT", 2000); } catch { /* ignore */ }
  } finally {
    s.close();
  }
}

/* 확인 메일 발송 결과 — 관리자 호출은 이 값을 응답으로 돌려줍니다 */
type MailOutcome = { status: "sent" | "failed" | "skipped"; reason?: string; to_domain?: string };

/* 결제완료·입금확인 안내 메일 — 실패해도 결제·다운로드·호출 응답에는 영향 없음 */
async function deliverConfirmMail(
  order: Record<string, unknown>,
  orderId: string,
  paidAt: string,
  opts: { mulNo?: string; channel: string; paidLabel?: string },
): Promise<MailOutcome> {
  const base = { order_id: orderId, pay_state: 4, mul_no: opts.mulNo || null };
  const customer = (order.customer ?? {}) as Record<string, unknown>;
  const customerEmail = validEmail(customer.email);
  const toAddr = MAIL_TEST_TO ? validEmail(MAIL_TEST_TO) : customerEmail;
  const channel = opts.channel;

  if (!mailReady) {
    await log({ ...base, result: "mail_skip_no_secret", raw: { channel, has_from: !!MAIL_FROM, has_user: !!SMTP_USER, has_pass: !!SMTP_PASS } });
    return { status: "skipped", reason: "no_secret" };
  }
  if (!toAddr) {
    await log({ ...base, result: "mail_skip_no_email", raw: { channel, had_customer_email: !!customer.email, test_to: !!MAIL_TEST_TO } });
    return { status: "skipped", reason: "no_email" };
  }

  const items = itemLines(order);
  const mo: MailOrder = {
    id: orderId,
    customerName: String(customer.name ?? "").trim() || "고객",
    items,
    total: Number(order.total_amount ?? 0),
    paidAt,
    paidLabel: opts.paidLabel ?? "결제일시",
    hasDigital: items.some((i) => i.gift || isDigitalItem(i.id)),
  };
  const mail = buildMail(order, mo, MAIL_TEST_TO ? String(MAIL_TEST_TO) : customerEmail);

  try {
    await smtpSend(toAddr, mail.subject, mail.text, mail.html);
    await log({
      ...base,
      result: "mail_sent",
      raw: {
        channel,
        to_domain: toAddr.split("@")[1] ?? "",
        test_redirect: !!MAIL_TEST_TO,
        subject: mail.subject,
        items: mo.items.length,
        digital: mo.hasDigital,
      },
    });
    return { status: "sent", to_domain: toAddr.split("@")[1] ?? "" };
  } catch (e) {
    await log({
      ...base,
      result: "mail_fail",
      raw: {
        channel,
        to_domain: toAddr.split("@")[1] ?? "",
        test_redirect: !!MAIL_TEST_TO,
        error: String((e as Error)?.message ?? e).slice(0, 200),
      },
    });
    return { status: "failed", reason: String((e as Error)?.message ?? e).slice(0, 120) };
  }
}

/* 페이앱 결제완료 안내 메일 */
async function notifyPaidMail(order: Record<string, unknown>, orderId: string, paidAt: string, mulNo: string) {
  await deliverConfirmMail(order, orderId, paidAt, { mulNo, channel: "payapp" });
}

/* ================= 관리자 입금확인 (JSON) ================= */

/* 관리자 Supabase Auth JWT 검증 — 아무나 호출해 메일을 보낼 수 없게 합니다.
   · /auth/v1/user 로 토큰을 실제 검증하고, 이메일이 ADMIN_EMAIL 과 같아야 합니다.
   · 자동화용으로 서비스 롤 키를 Bearer 로 보내는 호출도 같은 권한으로 인정합니다. */
async function verifyAdmin(req: Request): Promise<{ ok: true; who: string } | { ok: false; reason: string }> {
  const m = /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim());
  if (!m) return { ok: false, reason: "no_token" };
  const tok = m[1].trim();
  if (SR && tok === SR) return { ok: true, who: "service_role" };

  const res = await fetch(SB_URL + "/auth/v1/user", {
    headers: { apikey: SB_ANON || SR, Authorization: "Bearer " + tok },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return { ok: false, reason: "invalid_token_" + res.status };
  const user = await res.json().catch(() => null) as Record<string, unknown> | null;
  const email = String(user?.email ?? "").trim().toLowerCase();
  if (!email) return { ok: false, reason: "no_email" };
  if (ADMIN_EMAIL && email !== ADMIN_EMAIL) return { ok: false, reason: "not_admin" };
  return { ok: true, who: email };
}

async function handleAdmin(req: Request): Promise<Response> {
  const auth = await verifyAdmin(req);
  if (!auth.ok) {
    await log({ order_id: null, result: "admin_auth_fail", raw: { reason: auth.reason } });
    return json({ ok: false, error: "unauthorized", reason: auth.reason }, 401);
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const action = String(body.action ?? "confirm_deposit");
  if (action !== "confirm_deposit") return json({ ok: false, error: "unknown_action" }, 400);

  const orderId = String(body.order_id ?? body.id ?? "").trim();
  if (!orderId) return json({ ok: false, error: "order_id_required" }, 400);
  const resend = body.resend === true;

  const q = await sb(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,status,history,total_amount,items,customer,payment_method,paid_at,download_token`);
  const order = Array.isArray(q.data) && q.data.length ? q.data[0] as Record<string, unknown> : null;
  if (!order) {
    await log({ order_id: orderId, result: "admin_order_not_found", raw: { who: auth.who } });
    return json({ ok: false, error: "order_not_found" }, 404);
  }
  if (order.status === "취소·환불") {
    await log({ order_id: orderId, result: "admin_skip_canceled", raw: { who: auth.who } });
    return json({ ok: false, error: "canceled" }, 409);
  }

  /* 메일만 다시 보내기 — 상태·이력은 건드리지 않습니다. */
  if (resend) {
    const out = await deliverConfirmMail(order, orderId, String(order.paid_at ?? new Date().toISOString()), {
      channel: "admin_resend",
      paidLabel: "입금확인일시",
    });
    return json({ ok: true, order_id: orderId, status: order.status, mail: out.status, reason: out.reason ?? null, resend: true });
  }

  const now = new Date();
  const hist = Array.isArray(order.history) ? (order.history as Record<string, unknown>[]) : [];
  const digital = hasDigitalGoods(order);
  const patch: Record<string, unknown> = {
    status: "입금확인",
    history: [...hist, { status: "입금확인", at: now.toISOString(), via: "admin" }],
  };
  /* 결제완료와 같이 3일(파일마다 10회) 다운로드 권한을 입금확인 시점에 엽니다 */
  if (digital && !order.download_token) {
    patch.download_token = token();
    patch.download_expires_at = new Date(now.getTime() + DL_DAYS * 86400000).toISOString();
    patch.download_max_count = DL_MAX;
    patch.download_count = 0;
    patch.file_download_counts = {};
  }

  /* 발송 자격은 paid_at 을 처음 여는 한 호출 — 조건부 UPDATE 라 동시 호출·연타에도 1회만 통과합니다.
     무통장 주문은 이때 paid_at 이 입금 확인 시각이 됩니다. */
  const claim = await sb(`orders?id=eq.${encodeURIComponent(orderId)}&paid_at=is.null`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ ...patch, paid_at: now.toISOString() }),
  });
  const claimed = claim.ok && Array.isArray(claim.data) && claim.data.length === 1;

  if (!claimed) {
    /* 이미 paid_at 이 있는 주문(카드 결제 · 이미 확인한 주문) → 상태만 바꾸고 메일은 다시 보내지 않습니다 */
    const r = await sb(`orders?id=eq.${encodeURIComponent(orderId)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(patch),
    });
    if (!r.ok) {
      await log({ order_id: orderId, result: "admin_patch_fail", raw: { who: auth.who, status: r.status } });
      return json({ ok: false, error: "patch_failed", status: r.status }, 500);
    }
    await log({ order_id: orderId, result: "admin_skip_dup", raw: { who: auth.who } });
    return json({ ok: true, order_id: orderId, status: "입금확인", mail: "skipped", reason: "already_confirmed", download: !!patch.download_token });
  }

  const out = await deliverConfirmMail(order, orderId, now.toISOString(), {
    channel: "admin",
    paidLabel: "입금확인일시",
  });
  await log({ order_id: orderId, result: "admin_confirmed", raw: { who: auth.who, mail: out.status, mail_reason: out.reason ?? null, download: !!patch.download_token } });
  return json({
    ok: true,
    order_id: orderId,
    status: "입금확인",
    mail: out.status,
    reason: out.reason ?? null,
    to_domain: out.to_domain ?? null,
    download: !!patch.download_token,
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return text("SUCCESS");

  /* 관리자센터 호출(JSON)과 페이앱 통보(form-urlencoded)를 본문 형식으로 나눕니다 */
  const ctype = (req.headers.get("content-type") ?? "").toLowerCase();
  if (ctype.includes("application/json")) return await handleAdmin(req);

  const raw = await req.text();
  const p = new URLSearchParams(raw);
  const get = (k: string) => (p.get(k) ?? "").trim();

  const orderId = get("var1");
  const payState = Number(get("pay_state") || NaN);
  const price = Number(get("price") || NaN);
  const mulNo = get("mul_no");
  const base = {
    order_id: orderId || null,
    pay_state: Number.isFinite(payState) ? payState : null,
    price: Number.isFinite(price) ? price : null,
    mul_no: mulNo || null,
    raw: Object.fromEntries(p.entries()),
  };

  /* 1) 발신자 검증 — userid · linkkey · linkval · hash */
  const authOk = get("userid") === PAYAPP_USERID && get("linkkey") === LINKKEY && get("linkval") === LINKVAL;
  if (!authOk) {
    await log({ ...base, result: "auth_fail" });
    return text("FAIL", 200);
  }
  const responsedate = get("responsedate");
  if (responsedate && REQUESTKEY) {
    const expect = await sha256hex(PAYAPP_USERID + responsedate + REQUESTKEY);
    if (expect !== get("hash").toLowerCase()) {
      await log({ ...base, result: "hash_fail" });
      return text("FAIL", 200);
    }
  }

  if (!orderId) {
    await log({ ...base, result: "no_var1" });
    return text("SUCCESS");
  }

  /* 2) 주문 조회 + 결제금액 대조 */
  const q = await sb(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,status,history,total_amount,items,customer,download_token,download_expires_at,download_max_count,download_count,paid_at,pay_state,payapp_mul_no`);
  const order = Array.isArray(q.data) && q.data.length ? q.data[0] as Record<string, unknown> : null;
  if (!order) {
    await log({ ...base, result: "order_not_found" });
    return text("SUCCESS");
  }
  if (Number.isFinite(price) && Number(order.total_amount) !== price) {
    await log({ ...base, result: "price_mismatch" });
    return text("FAIL", 200);
  }

  const now = new Date();
  const expires = new Date(now.getTime() + DL_DAYS * 86400000).toISOString();
  const hist = Array.isArray(order.history) ? (order.history as Record<string, unknown>[]) : [];

  /* 3) 상태별 처리 */
  if (payState === 4) {
    // 결제완료 — 이미 열려 있으면 그대로 두고 중복 호출에 안전하게 처리
    const wasPaid = Number(order.pay_state) === 4 || order.status === "결제완료" || !!order.paid_at;

    /* 안내 발송 자격 — paid_at 이 비어 있는 첫 호출만 얻습니다(중복·동시 통보 안전).
       본 patch 가 paid_at 을 채우기 전에 먼저 잡아야 하므로 아래 patch 보다 앞에 둡니다. */
    let notifyClaim = false;
    const notifyReady = smsReady || mailReady;
    if (!wasPaid && notifyReady) {
      const claim = await sb(`orders?id=eq.${encodeURIComponent(orderId)}&paid_at=is.null&select=id`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ paid_at: now.toISOString() }),
      });
      notifyClaim = claim.ok && Array.isArray(claim.data) && claim.data.length === 1;
      if (!notifyClaim) await log({ ...base, result: "notify_skip_dup", raw: { status: claim.status } });
    } else if (!wasPaid && !notifyReady) {
      await log({ ...base, result: "notify_skip_no_channel", raw: { mail: mailReady, sms: smsReady } });
    }

    const patch: Record<string, unknown> = {
      status: "결제완료",
      pay_state: 4,
      paid_at: order.paid_at ?? now.toISOString(),
      download_token: order.download_token ?? token(),
      download_expires_at: order.download_expires_at ?? expires,
      download_max_count: order.download_max_count ?? DL_MAX,
      payapp_mul_no: mulNo || null,
      history: [...hist, { status: "결제완료", at: now.toISOString(), via: "payapp" }],
    };
    const r = await sb(`orders?id=eq.${encodeURIComponent(orderId)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(patch),
    });
    await log({ ...base, result: r.ok ? "paid" : "patch_fail" });

    /* 결제완료가 처음 확정된 호출에만 안내 메일·문자 — 응답을 붙잡지 않도록 백그라운드로 넘깁니다. */
    if (r.ok && notifyClaim) {
      const paidAt = String(order.paid_at ?? patch.paid_at);
      const jobs: Promise<unknown>[] = [];
      if (mailReady) jobs.push(notifyPaidMail(order, orderId, paidAt, mulNo));
      if (smsReady) jobs.push(notifyPaidSms(order, orderId, get("recvphone"), mulNo));
      const job = Promise.allSettled(jobs);
      const er = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
      if (er && typeof er.waitUntil === "function") er.waitUntil(job);
      else await job;
    }
    return text(r.ok ? "SUCCESS" : "FAIL", 200);
  }

  if (payState === 9 || payState === 64) {
    // 승인취소 — 결제완료 상태에서 취소. 다운로드 권한도 닫습니다.
    if (order.status !== "취소·환불") {
      const r = await sb(`orders?id=eq.${encodeURIComponent(orderId)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          status: "취소·환불",
          pay_state: payState,
          download_expires_at: null,
          history: [...hist, { status: "취소·환불", at: now.toISOString(), via: "payapp" }],
        }),
      });
      await log({ ...base, result: r.ok ? "canceled" : "patch_fail" });
    } else {
      await log({ ...base, result: "canceled_dup" });
    }
    return text("SUCCESS");
  }

  /* 요청취소(8·32) · 결제대기(10) · 부분취소(70·71)는 상태를 바꾸지 않고 기록만 남깁니다 */
  await log({ ...base, result: "noted_" + String(payState) });
  return text("SUCCESS");
});
