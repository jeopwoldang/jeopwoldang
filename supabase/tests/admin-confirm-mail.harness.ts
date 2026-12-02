// admin-confirm-mail.harness.ts — 관리자 입금확인 → 확인 메일 로컬 검증
// 실제 소스(supabase/functions/payapp-feedback/index.ts)를 그대로 불러와
// 가짜 Supabase REST · 가짜 SMTP(SSL)로 돌립니다.
// 실행: /workspace/.tmp/deno2/deno run --allow-net --allow-env --allow-read --allow-write supabase/tests/admin-confirm-mail.harness.ts

const ROOT = new URL("../../", import.meta.url).pathname; // .../jeopwoldang_repo/
const SRC = ROOT + "supabase/functions/payapp-feedback/index.ts";
const OUT = ROOT + ".tmp-harness/fn.ts";
await Deno.mkdir(ROOT + ".tmp-harness", { recursive: true });

const SB_PORT = 8812;

const calls: {
  smtp: string[];
  patches: { query: string; body: Record<string, unknown> }[];
  logs: Record<string, unknown>[];
} = { smtp: [], patches: [], logs: [] };

let orders: Record<string, unknown>[] = [];
let smtpFailAuth = false;
let mails: string[] = [];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/* ---------------- 가짜 Supabase REST + Auth ---------------- */
Deno.serve({ port: SB_PORT, hostname: "127.0.0.1" }, async (req) => {
  const url = new URL(req.url);
  const p = url.pathname;

  if (p === "/auth/v1/user") {
    const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer /i, "");
    if (tok === "admin-token") return json({ id: "u1", email: "jeopwoldang@naver.com" });
    if (tok === "other-token") return json({ id: "u2", email: "someone@example.com" });
    return json({ message: "invalid token" }, 401);
  }

  const path = p.replace("/rest/v1/", "");
  const body = req.method === "PATCH" || req.method === "POST" ? await req.json().catch(() => null) : null;

  if (path === "orders" && req.method === "GET") {
    const idEq = url.searchParams.get("id") ?? "";
    const want = idEq.replace(/^eq\./, "");
    const rows = want ? orders.filter((o) => o.id === want) : orders;
    return json(rows);
  }
  if (path === "orders" && req.method === "PATCH") {
    calls.patches.push({ query: url.search, body: (body ?? {}) as Record<string, unknown> });
    const row = orders[0];
    if (url.searchParams.get("paid_at") === "is.null") {
      // 실제 DB처럼 지금 상태를 보고 판정하고, 성공하면 실제로 값을 채웁니다
      if (!row || row.paid_at != null) return json([]);
      Object.assign(row, body ?? {});
      return json([{ id: row.id }]);
    }
    if (!row) return json([]);
    Object.assign(row, body ?? {});
    return new Response(null, { status: 204 });
  }
  if (path === "payapp_feedback_log" && req.method === "POST") {
    calls.logs.push(body as Record<string, unknown>);
    return new Response(null, { status: 201 });
  }
  return json({ error: "unexpected " + req.method + " " + path }, 404);
});

/* ---------------- 가짜 SMTP (SSL 소켓) ---------------- */
type FakeConn = { read: (b: Uint8Array) => Promise<number | null>; write: (b: Uint8Array) => Promise<number>; close: () => void };
let currentSmtp: FakeSmtp | null = null;

class FakeSmtp {
  queue: string[] = [];
  waiting: (() => void) | null = null;
  closed = false;
  buf = "";
  data = "";
  inData = false;
  step = 0;
  constructor() {
    this.push("220 smtp.naver.com ESMTP\r\n");
  }
  push(s: string) {
    this.queue.push(s);
    this.waiting?.();
    this.waiting = null;
  }
  async read(b: Uint8Array): Promise<number | null> {
    while (!this.queue.length) {
      if (this.closed) return null;
      await new Promise<void>((r) => { this.waiting = r; });
    }
    const chunk = new TextEncoder().encode(this.queue.shift() as string);
    b.set(chunk.subarray(0, b.length));
    return Math.min(chunk.length, b.length);
  }
  async write(b: Uint8Array): Promise<number> {
    const s = new TextDecoder().decode(b);
    calls.smtp.push(s);
    this.buf += s;
    if (this.inData) {
      this.data += s;
      if (this.data.includes("\r\n.\r\n")) {
        this.inData = false;
        mails.push(this.data);
        this.data = "";
        this.buf = "";
        this.push("250 Message accepted\r\n");
      }
      return b.length;
    }
    let idx = this.buf.indexOf("\r\n");
    while (idx >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      this.command(line);
      idx = this.buf.indexOf("\r\n");
    }
    return b.length;
  }
  command(line: string) {
    const up = line.toUpperCase();
    if (up.startsWith("EHLO")) { this.push("250-smtp.naver.com\r\n250 AUTH LOGIN\r\n"); return; }
    if (up === "AUTH LOGIN") { this.step = 1; this.push("334 VXNlcm5hbWU6\r\n"); return; }
    if (this.step === 1) { this.step = 2; this.push("334 UGFzc3dvcmQ6\r\n"); return; }
    if (this.step === 2) {
      this.step = 0;
      this.push(smtpFailAuth ? "535 Authentication failed\r\n" : "235 Authentication successful\r\n");
      return;
    }
    if (up.startsWith("MAIL FROM")) { this.push("250 OK\r\n"); return; }
    if (up.startsWith("RCPT TO")) { this.push("250 OK\r\n"); return; }
    if (up === "DATA") { this.inData = true; this.push("354 End data with <CR><LF>.<CR><LF>\r\n"); return; }
    if (up === "QUIT") { this.push("221 Bye\r\n"); this.closed = true; return; }
    this.push("500 What?\r\n");
  }
  close() { this.closed = true; }
}

/* ---------------- 소스 로더 ---------------- */
type Handler = (r: Request) => Promise<Response>;
let nonce = 0;
async function load(env: Record<string, string | null>): Promise<Handler> {
  for (const [k, v] of Object.entries(env)) v === null ? Deno.env.delete(k) : Deno.env.set(k, v);
  const src = await Deno.readTextFile(SRC);
  const patched = src
    .replace("Deno.serve(", "globalThis.__handler = (")
    .replace("const conn = await Deno.connectTls(", "const conn = await globalThis.__connectTls(");
  const file = OUT.replace(/\.ts$/, `_${++nonce}.ts`);
  await Deno.writeTextFile(file, patched);
  delete (globalThis as Record<string, unknown>).__handler;
  await import("file://" + file + "?v=" + nonce);
  const h = (globalThis as { __handler?: Handler }).__handler;
  if (!h) throw new Error("handler 캡처 실패");
  return h;
}
(globalThis as Record<string, unknown>).__connectTls = (_o: unknown) => {
  currentSmtp = new FakeSmtp();
  return Promise.resolve(currentSmtp as unknown as FakeConn);
};

/* ---------------- 테스트 ---------------- */
const results: string[] = [];
function check(name: string, cond: boolean, detail = "") {
  results.push(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}
function b64decode(s: string) {
  const norm = s.replace(/\s+/g, "");
  const bin = atob(norm);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function adminReq(body: unknown, token = "admin-token", ctype = "application/json") {
  return new Request("http://x/payapp-feedback", {
    method: "POST",
    headers: { "Content-Type": ctype, ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  });
}

function resetBank() {
  calls.smtp.length = 0; calls.patches.length = 0; calls.logs.length = 0; mails = [];
  smtpFailAuth = false;
  orders = [{
    id: "JWD-20261202-1001", status: "입금대기",
    history: [{ status: "입금대기", at: "2026-12-02T00:00:00Z" }],
    total_amount: 39800,
    items: [{ id: "saju1", name: "종합 사주분석지", option: "1인", qty: 1, price: 39800, amount: 39800 }],
    customer: { name: "심송이", phone: "010-3767-6464", email: "buyer@example.com" },
    payment_method: "bank", paid_at: null, download_token: null,
  }];
}

const ENV = {
  SUPABASE_URL: "http://127.0.0.1:" + SB_PORT,
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
  SUPABASE_ANON_KEY: "anon-test",
  ADMIN_EMAIL: "jeopwoldang@naver.com",
  MAIL_FROM: "jeopwoldang@naver.com",
  MAIL_FROM_NAME: "접월당",
  SMTP_USER: "jeopwoldang@naver.com",
  SMTP_PASS: "app-password-test",
  SMTP_HOST: "127.0.0.1",     // 실제로는 연결하지 않음(__connectTls 가 가로챔)
  SMTP_PORT: "465",
  MAIL_TEST_TO: null,
  PAYAPP_LINKKEY: "LK",
  PAYAPP_LINKVAL: "LV",
  PAYAPP_REQUESTKEY: null,
  PAYAPP_USERID: "jeopwoldang",
  ALIGO_API_KEY: null, ALIGO_USER_ID: null, ALIGO_SENDER: null,
};

/* 1) 인증 없음 / 남의 토큰 / 잘못된 토큰 */
{
  const h = await load(ENV);
  resetBank();
  const r1 = await h(adminReq({ order_id: "JWD-20261202-1001" }, ""));
  check("인증 없음: 401", r1.status === 401, String(r1.status));
  const r2 = await h(adminReq({ order_id: "JWD-20261202-1001" }, "other-token"));
  check("관리자 아님: 401 not_admin", r2.status === 401 && (await r2.json()).reason === "not_admin");
  const r3 = await h(adminReq({ order_id: "JWD-20261202-1001" }, "garbage"));
  check("잘못된 토큰: 401", r3.status === 401, String(r3.status));
  check("인증 실패: 주문 무변경", orders[0].status === "입금대기" && orders[0].paid_at == null);
  check("인증 실패: 메일 없음", mails.length === 0);
}

/* 2) 첫 입금확인 — 상태 전환 + 메일 1건 + paid_at 기록 */
{
  const h = await load(ENV);
  resetBank();
  const res = await h(adminReq({ action: "confirm_deposit", order_id: "JWD-20261202-1001" }));
  const data = await res.json();
  check("입금확인: 200 ok", res.status === 200 && data.ok === true, JSON.stringify(data));
  check("입금확인: status 반영", data.status === "입금확인" && orders[0].status === "입금확인", String(orders[0].status));
  check("입금확인: paid_at 기록", typeof orders[0].paid_at === "string", String(orders[0].paid_at));
  check("입금확인: history 추가", Array.isArray(orders[0].history) && (orders[0].history as unknown[]).length === 2);
  check("입금확인: mail=sent", data.mail === "sent", String(data.mail));
  check("입금확인: SMTP 메일 1통", mails.length === 1, `mails=${mails.length}`);
  check("입금확인: 다운로드 토큰 없음(사주 상품)", data.download === false && !orders[0].download_token);
  check("입금확인: 로그 admin_confirmed", calls.logs.some((l) => l.result === "admin_confirmed"));

  const mail = mails[0] ?? "";
  check("메일: 수신자", /^To: <buyer@example\.com>/m.test(mail), (mail.match(/^To: .*/m) ?? [""])[0]);
  check("메일: 발신자", /^From: .*<jeopwoldang@naver\.com>/m.test(mail));
  const subj = (/^Subject: =\?UTF-8\?B\?([^?]+)\?=/m.exec(mail) ?? [])[1];
  check("메일: 제목", subj ? b64decode(subj) === "[접월당] 결제가 확인되었습니다" : false, subj ? b64decode(subj) : "(없음)");
  const parts = mail.split(/--jwd-[0-9a-f]+\r\n/);
  const plain = parts.find((p) => p.includes("text/plain")) ?? "";
  const html = parts.find((p) => p.includes("text/html")) ?? "";
  const plainBody = b64decode((plain.split("\r\n\r\n")[1] ?? "").replace(/--.*$/s, ""));
  check("메일 본문(텍스트): 인사·확인 문구", plainBody.includes("심송이님, 안녕하세요") && plainBody.includes("접월당을 찾아주셔서 감사합니다.\n소중한 결제 확인이 정상적으로 완료되었습니다.\n보내주신 생년월일시를 바탕으로 사주 흐름을 꼼꼼히 살피고, 정성스럽게 해석하여 보기 좋은 맞춤 분석지로 만들어 보내드리겠습니다."), plainBody.slice(0, 80));
  check("메일 본문(텍스트): 주문정보", plainBody.includes("JWD-20261202-1001") && plainBody.includes("39,800원") && plainBody.includes("입금확인일시"));
  const htmlBody = b64decode((html.split("\r\n\r\n")[1] ?? "").replace(/--.*$/s, ""));
  check("메일 본문(HTML): 확인 문구", htmlBody.includes("접월당을 찾아주셔서 감사합니다.") && htmlBody.includes("소중한 결제 확인이 정상적으로 완료되었습니다.") && htmlBody.includes("보내주신 생년월일시를 바탕으로 사주 흐름을 꼼꼼히 살피고, 정성스럽게 해석하여 보기 좋은 맞춤 분석지로 만들어 보내드리겠습니다."));
  check("메일 본문: 옛 문구 없음", !plainBody.includes("결제확인 되셨습니다") && !htmlBody.includes("결제확인 되셨습니다") && !htmlBody.includes("정성스레"));
}

/* 3) 같은 주문을 한 번 더 입금확인 — 메일 재발송 없음 */
{
  const h = await load(ENV);
  resetBank();
  await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const first = mails.length;
  const res = await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const data = await res.json();
  check("재클릭: 200 ok", res.status === 200 && data.ok === true);
  check("재클릭: mail=skipped", data.mail === "skipped" && data.reason === "already_confirmed", JSON.stringify(data));
  check("재클릭: 메일 그대로 1통", mails.length === first, `mails=${mails.length}`);
  check("재클릭: 로그 admin_skip_dup", calls.logs.some((l) => l.result === "admin_skip_dup"));
}

/* 4) 동시 클릭(경합) — 다른 호출이 paid_at 을 먼저 가져간 경우 */
{
  const h = await load(ENV);
  resetBank();
  orders[0].paid_at = "2026-12-02T01:00:00Z";   // 다른 호출이 먼저 선점
  const res = await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const data = await res.json();
  check("경합: 상태는 입금확인", orders[0].status === "입금확인" && data.status === "입금확인");
  check("경합: 메일 없음", mails.length === 0 && data.mail === "skipped", `mails=${mails.length}`);
}

/* 5) 이메일 없는 주문 — 상태는 바뀌고 메일은 건너뜀 */
{
  const h = await load(ENV);
  resetBank();
  (orders[0].customer as Record<string, unknown>).email = "";
  const res = await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const data = await res.json();
  check("이메일 없음: 상태 반영", orders[0].status === "입금확인");
  check("이메일 없음: mail=skipped no_email", data.mail === "skipped" && data.reason === "no_email", JSON.stringify(data));
  check("이메일 없음: SMTP 접속 없음", calls.smtp.length === 0);
}

/* 6) SMTP 인증 실패 — 상태는 바뀌고 결과는 failed(로그 mail_fail) */
{
  const h = await load(ENV);
  resetBank();
  smtpFailAuth = true;
  const res = await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const data = await res.json();
  check("SMTP 실패: 상태 반영", orders[0].status === "입금확인");
  check("SMTP 실패: mail=failed", data.mail === "failed", JSON.stringify(data));
  check("SMTP 실패: 로그 mail_fail", calls.logs.some((l) => l.result === "mail_fail"));
}

/* 7) 취소·환불 주문 — 거절 */
{
  const h = await load(ENV);
  resetBank();
  orders[0].status = "취소·환불";
  const res = await h(adminReq({ order_id: "JWD-20261202-1001" }));
  check("취소 주문: 409", res.status === 409, String(res.status));
  check("취소 주문: 메일 없음", mails.length === 0);
}

/* 8) 없는 주문 — 404 */
{
  const h = await load(ENV);
  resetBank();
  const res = await h(adminReq({ order_id: "JWD-NOPE" }));
  check("없는 주문: 404", res.status === 404, String(res.status));
}

/* 9) 디지털 굿즈 주문 — 입금확인 시 3일·파일별 10회 다운로드 열림 + 메일에 다운로드 안내 */
{
  const h = await load(ENV);
  resetBank();
  orders[0].items = [
    { id: "new2027", name: "2027 정미년 신년운세", option: "1인", qty: 1, price: 34900, amount: 34900,
      gift: { theme: "gift-watercolor", item: "horse" } },
  ];
  orders[0].total_amount = 34900;
  const res = await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const data = await res.json();
  check("굿즈: download=true", data.download === true && !!orders[0].download_token);
  check("굿즈: 3일 만료", !!orders[0].download_expires_at && (orders[0].download_max_count === 10));
  const plain = (() => {
    const mail = mails[0] ?? "";
    const p = mail.split(/--jwd-[0-9a-f]+\r\n/).find((x) => x.includes("text/plain")) ?? "";
    return b64decode((p.split("\r\n\r\n")[1] ?? "").replace(/--.*$/s, ""));
  })();
  check("굿즈: 메일 다운로드 안내", plain.includes("디지털 굿즈 다운로드") && plain.includes("파일마다 최대 10회"));
}

/* 10) resend:true — 상태·이력 그대로, 메일만 다시 */
{
  const h = await load(ENV);
  resetBank();
  await h(adminReq({ order_id: "JWD-20261202-1001" }));
  const histLen = (orders[0].history as unknown[]).length;
  const res = await h(adminReq({ order_id: "JWD-20261202-1001", resend: true }));
  const data = await res.json();
  check("재발송: mail=sent", data.mail === "sent" && data.resend === true, JSON.stringify(data));
  check("재발송: 메일 2통", mails.length === 2, `mails=${mails.length}`);
  check("재발송: 이력 그대로", (orders[0].history as unknown[]).length === histLen);
  check("재발송: 로그 채널 admin_resend", calls.logs.some((l) => l.result === "mail_sent" && (l.raw as Record<string, unknown>)?.channel === "admin_resend"));
}

/* 11) 페이앱 웹훅 회귀 — form-urlencoded 는 기존 경로 그대로 (SUCCESS + 결제완료 + 메일 1통) */
{
  const h = await load(ENV);
  resetBank();
  const form = new URLSearchParams({
    userid: "jeopwoldang", linkkey: "LK", linkval: "LV", responsedate: "20261202090000",
    price: "39800", pay_state: "4", var1: "JWD-20261202-1001", mul_no: "900123",
  });
  const res = await h(new Request("http://x/payapp-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  }));
  const body = await res.text();
  check("웹훅: 응답 SUCCESS", res.status === 200 && body === "SUCCESS", `${res.status} ${body}`);
  check("웹훅: 결제완료 전환", orders[0].status === "결제완료" && orders[0].pay_state === 4);
  check("웹훅: 메일 1통", mails.length === 1, `mails=${mails.length}`);
  check("웹훅: 로그 채널 payapp", calls.logs.some((l) => l.result === "mail_sent" && (l.raw as Record<string, unknown>)?.channel === "payapp"));
}

/* 12) MAIL_TEST_TO 가 있으면 고객 주소 대신 그 주소로 */
{
  const h = await load({ ...ENV, MAIL_TEST_TO: "jeopwoldang@naver.com" });
  resetBank();
  await h(adminReq({ order_id: "JWD-20261202-1001" }));
  check("테스트 수신자: To 교체", /^To: <jeopwoldang@naver\.com>/m.test(mails[0] ?? ""), (mails[0] ?? "").match(/^To: .*/m)?.[0] ?? "");
}

const failed = results.filter((r) => r.startsWith("FAIL"));
console.log(results.join("\n"));
console.log(`\n${results.length - failed.length}/${results.length} 통과`);
Deno.exit(failed.length ? 1 : 0);
