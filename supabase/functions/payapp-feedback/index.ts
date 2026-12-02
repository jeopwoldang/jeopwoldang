// 접월당 蝶月堂 — 페이앱 결제 통보(feedbackurl) 수신 Edge Function
// 페이앱 서버가 결제 승인·취소 시 POST(x-www-form-urlencoded)로 호출합니다.
// userid · linkkey · linkval · hash · 결제금액을 모두 대조한 뒤에만
// 주문을 '결제완료'로 바꾸고 3일(72시간) 다운로드 권한을 발급합니다.
// 결제완료가 처음 확정될 때 알리고(Aligo) 단문 SMS로 안내 문자를 한 번 보냅니다.
//
// 필요한 시크릿: PAYAPP_LINKKEY, PAYAPP_LINKVAL, PAYAPP_REQUESTKEY (PAYAPP_USERID는 선택)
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return text("SUCCESS");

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
  const q = await sb(`orders?id=eq.${encodeURIComponent(orderId)}&select=id,status,history,total_amount,customer,download_token,download_expires_at,download_max_count,download_count,paid_at,pay_state,payapp_mul_no`);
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

    /* 안내 문자 발송 자격 — paid_at 이 비어 있는 첫 호출만 얻습니다(중복·동시 통보 안전).
       본 patch 가 paid_at 을 채우기 전에 먼저 잡아야 하므로 아래 patch 보다 앞에 둡니다. */
    let smsClaim = false;
    if (!wasPaid && smsReady) {
      const claim = await sb(`orders?id=eq.${encodeURIComponent(orderId)}&paid_at=is.null&select=id`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ paid_at: now.toISOString() }),
      });
      smsClaim = claim.ok && Array.isArray(claim.data) && claim.data.length === 1;
      if (!smsClaim) await log({ ...base, result: "sms_skip_dup", raw: { status: claim.status } });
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

    /* 결제완료가 처음 확정된 호출에만 안내 문자 — 응답을 붙잡지 않도록 백그라운드로 넘깁니다. */
    if (r.ok && smsClaim) {
      const job = notifyPaidSms(order, orderId, get("recvphone"), mulNo);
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
