// analysis-mail.harness.ts — 카드형 분석지 메일(7일 열람 링크) 로컬 검증
// 실제 소스(supabase/functions/analysis-mail/index.ts)를 그대로 불러와
// 가짜 Supabase REST·Storage·Auth · 가짜 SMTP(SSL)로 돌립니다.
// 실행: deno run --allow-net --allow-env --allow-read --allow-write supabase/tests/analysis-mail.harness.ts

const ROOT = new URL("../../", import.meta.url).pathname; // .../jeopwoldang_repo/
const SRC = ROOT + "supabase/functions/analysis-mail/index.ts";
const OUT = ROOT + ".tmp-harness/analysis-mail.ts";
await Deno.mkdir(ROOT + ".tmp-harness", { recursive: true });

const SB_PORT = 8821;
const SB = `http://127.0.0.1:${SB_PORT}`;

type Doc = Record<string, unknown>;
const state: {
  docs: Doc[];
  files: Set<string>;
  folders: { name: string; id: null }[];
  deleted: string[][];
  mails: string[];
  patches: { query: string; body: Doc }[];
  smtpFail: boolean;
  inserted: Doc[];
} = { docs: [], files: new Set(), folders: [], deleted: [], mails: [], patches: [], smtpFail: false, inserted: [] };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function toQuery(url: URL) {
  const q: Record<string, string> = {};
  for (const [k, v] of url.searchParams) q[k] = v;
  return q;
}

/* ---------------- 가짜 Supabase (REST · Storage · Auth) ---------------- */
Deno.serve({ port: SB_PORT, hostname: "127.0.0.1" }, async (req) => {
  const url = new URL(req.url);
  const p = url.pathname;

  if (p === "/auth/v1/user") {
    const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer /i, "");
    if (tok === "admin-token") return json({ id: "u1", email: "jeopwoldang@naver.com" });
    if (tok === "other-token") return json({ id: "u2", email: "someone@example.com" });
    return json({ message: "invalid token" }, 401);
  }

  /* 업로드용 서명 URL */
  if (p.startsWith("/storage/v1/object/upload/sign/")) {
    const target = p.replace("/storage/v1/object/upload/sign/", "");
    return json({ url: `/object/upload/sign/${target}?token=signed-upload-token`, token: "signed-upload-token" });
  }
  /* 다운로드 서명 URL */
  if (p.startsWith("/storage/v1/object/sign/")) {
    const target = p.replace("/storage/v1/object/sign/", "");
    return json({ signedURL: `/object/sign/${target}?token=signed-download-token` });
  }
  /* 파일 목록 */
  if (p.startsWith("/storage/v1/object/list/")) {
    const body = await req.json().catch(() => ({})) as { prefix?: string };
    const prefix = body.prefix ?? "";
    if (prefix === "analysis") return json(state.folders);
    const inner: Doc[] = [];
    for (const f of state.files) {
      if (!f.startsWith(prefix + "/")) continue;
      const name = f.slice(prefix.length + 1);
      if (name.includes("/")) continue;
      inner.push({ name, id: "obj-" + name });
    }
    return json(inner);
  }
  /* 파일 삭제 */
  if (p.startsWith("/storage/v1/object/") && req.method === "DELETE") {
    const body = await req.json().catch(() => ({})) as { prefixes?: string[] };
    const keys = body.prefixes ?? [];
    state.deleted.push(keys);
    keys.forEach((k) => state.files.delete(k));
    return json([]);
  }
  /* 파일 존재(HEAD) */
  if (p.startsWith("/storage/v1/object/") && req.method === "HEAD") {
    const target = decodeURIComponent(p.replace("/storage/v1/object/", "")).replace(/^analysis-pdf\//, "");
    return new Response(null, { status: state.files.has(target) ? 200 : 404 });
  }

  /* REST */
  if (p.startsWith("/rest/v1/")) {
    const table = p.replace("/rest/v1/", "");
    const q = toQuery(url);
    const body = req.method === "POST" || req.method === "PATCH" ? await req.json().catch(() => null) : null;

    if (table === "analysis_docs" && req.method === "POST") {
      const rows = (Array.isArray(body) ? body : [body]) as Doc[];
      for (const r of rows) {
        const row: Doc = { id: "doc-" + (state.docs.length + 1), open_count: 0, ...r };
        state.docs.push(row);
        state.inserted.push(row);
      }
      return json(rows.map((r, i) => ({ id: "doc-" + (state.docs.length - rows.length + i + 1), ...r })), 201);
    }
    if (table === "analysis_docs" && req.method === "PATCH") {
      state.patches.push({ query: url.search, body: (body ?? {}) as Doc });
      const id = (q.id ?? "").replace(/^eq\./, "");
      const row = state.docs.find((d) => d.id === id);
      if (row) Object.assign(row, body ?? {});
      return new Response(null, { status: 204 });
    }
    if (table === "analysis_docs" && req.method === "GET") {
      if (q.token) {
        const want = q.token.replace(/^eq\./, "");
        return json(state.docs.filter((d) => d.token === want));
      }
      return json(state.docs.slice().reverse().slice(0, Number(q.limit ?? 40)));
    }
  }
  return json({ error: "unexpected " + req.method + " " + p }, 404);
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
  constructor() { this.push("220 smtp.naver.com ESMTP\r\n"); }
  push(s: string) { this.queue.push(s); this.waiting?.(); this.waiting = null; }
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
    this.buf += s;
    if (this.inData) {
      this.data += s;
      if (this.data.includes("\r\n.\r\n")) {
        this.inData = false;
        state.mails.push(this.data);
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
      this.push(state.smtpFail ? "535 Authentication failed\r\n" : "235 Authentication successful\r\n");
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
(globalThis as Record<string, unknown>).__connectTls = (_o: unknown) => {
  currentSmtp = new FakeSmtp();
  return Promise.resolve(currentSmtp as unknown as FakeConn);
};

/* ---------------- 소스 로더 ---------------- */
type Handler = (r: Request) => Promise<Response>;
let nonce = 0;
const ENV: Record<string, string | null> = {
  SUPABASE_URL: SB,
  SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
  SUPABASE_ANON_KEY: "anon-test",
  ADMIN_EMAIL: "jeopwoldang@naver.com",
  MAIL_FROM: "jeopwoldang@naver.com",
  MAIL_FROM_NAME: "접월당",
  SMTP_USER: "jeopwoldang@naver.com",
  SMTP_PASS: "app-password-test",
  SMTP_HOST: "127.0.0.1",   // 실제로 연결하지 않음(__connectTls 가 가로챔)
  SMTP_PORT: "465",
  MAIL_TEST_TO: null,
};

async function load(env: Record<string, string | null> = ENV): Promise<Handler> {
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

/* ---------------- 테스트 ---------------- */
const results: string[] = [];
function check(name: string, cond: boolean, detail = "") {
  results.push(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}
function b64decode(s: string) {
  const norm = s.replace(/\s+/g, "");
  const bin = atob(norm);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
/* multipart/alternative 메일에서 text·html 파트를 꺼냅니다 */
function parts(mail: string) {
  const out: { text: string; html: string; headers: string } = { text: "", html: "", headers: mail.split("\r\n\r\n")[0] ?? "" };
  const chunks = mail.split(/--jwd-[0-9a-f]+\r?\n/).slice(1);
  for (const c of chunks) {
    const cut = c.split(/\r?\n--jwd-/)[0] ?? c;
    const sep = cut.indexOf("\r\n\r\n");
    if (sep < 0) continue;
    const head = cut.slice(0, sep);
    const bodyRaw = cut.slice(sep + 4).replace(/\r\n--$/, "").trim();
    if (!head || !bodyRaw) continue;
    const decoded = b64decode(bodyRaw);
    if (/text\/plain/.test(head)) out.text = decoded;
    if (/text\/html/.test(head)) out.html = decoded;
  }
  return out;
}
function adminReq(body: unknown, token: string | null = "admin-token") {
  return new Request("http://x/analysis-mail", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  });
}
function publicReq(body: unknown) {
  return new Request("http://x/analysis-mail", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}
function reset() {
  state.docs = []; state.inserted = []; state.mails = []; state.patches = []; state.deleted = [];
  state.files = new Set(["analysis/20261205/aaaa1111.pdf", "analysis/20261127/old.pdf"]);
  state.folders = [{ name: "20261127", id: null }, { name: "20261205", id: null }, { name: "2026120", id: null }];
  state.smtpFail = false;
}

const GUIDE = "[후기 작성 가이드라인]\n• 작성 기한: 수령 후 일주일 이내 블로그 후기 포스팅 1편";

/* 1) 인증 */
{
  const h = await load(); reset();
  const r1 = await h(adminReq({ action: "send" }, null));
  check("인증 없음: 401", r1.status === 401, String(r1.status));
  const r2 = await h(adminReq({ action: "preview" }, "other-token"));
  check("관리자 아님: 401 not_admin", r2.status === 401 && (await r2.json()).reason === "not_admin");
  const r3 = await h(adminReq({ action: "list" }, "garbage"));
  check("잘못된 토큰: 401", r3.status === 401);
  check("인증 실패: 메일 없음", state.mails.length === 0);
}

/* 2) 미리보기 — 기본(가이드 없음) */
{
  const h = await load(); reset();
  const res = await h(adminReq({ action: "preview", name: "양은아", product: "2027 정미년 신년운세" }));
  const d = await res.json();
  check("미리보기: 200", res.status === 200 && d.ok === true);
  check("미리보기: 제목", d.subject === "[접월당] 양은아님의 2027 정미년 신년운세 분석지가 도착했습니다", String(d.subject));
  check("미리보기: 큰 제목 문구", typeof d.html === "string" && d.html.includes("양은아님의<br>사주 풀이가 도착했습니다."));
  check("미리보기: 1:1 맞춤 부제", typeof d.html === "string" && d.html.includes("1:1 맞춤 2027 정미년 신년운세"));
  check("미리보기: 버튼 문구", typeof d.html === "string" && d.html.includes("내 사주 분석지 열어보기"));
  check("미리보기: 배너 절대 URL", typeof d.html === "string" && d.html.includes("https://jeopwoldang.com/store/assets/mail_banner.jpg"));
  check("미리보기: 가이드 박스 없음", typeof d.html === "string" && !d.html.includes("후기 작성 가이드라인"));
  check("미리보기: 7일 안내", typeof d.html === "string" && d.html.includes("7일간 보관 후 자동 삭제"));
  check("미리보기: 푸터", typeof d.html === "string" && d.html.includes("달빛 아래 나비가 길을 찾아가듯"));
  check("미리보기: 링크는 #", typeof d.html === "string" && d.html.includes('href="#"'));
  check("미리보기: 발송 없음", state.mails.length === 0 && state.docs.length === 0);
}

/* 3) 미리보기 — 가이드 포함 + 반려동물 + 괄호 상품명 */
{
  const h = await load(); reset();
  const res = await h(adminReq({ action: "preview", name: "김민정", product: "반려동물 사주분석지", guide: GUIDE }));
  const d = await res.json();
  check("가이드: 회색 박스", typeof d.html === "string" && d.html.includes("[후기 작성 가이드라인]") && d.html.includes("background:#f2f1f3"));
  check("가이드: 줄바꿈 보존", typeof d.html === "string" && d.html.includes("[후기 작성 가이드라인]<br>• 작성 기한"));
  check("반려동물: 제목", d.subject === "[접월당] 김민정님의 반려동물 사주 분석지가 도착했습니다", String(d.subject));
  check("반려동물: 큰 제목", typeof d.html === "string" && d.html.includes("반려동물 사주 풀이가 도착했습니다."));

  const res2 = await h(adminReq({ action: "preview", name: "박하늘", product: "연애운 (솔로)" }));
  const d2 = await res2.json();
  check("괄호 상품명: 부제 정리", typeof d2.html === "string" && d2.html.includes("1:1 맞춤 연애운<"), String(d2.html).slice(0, 0));
}

/* 4) 업로드용 서명 URL */
{
  const h = await load(); reset();
  const res = await h(adminReq({ action: "upload-url", file_name: "김민정_연애운.pdf" }));
  const d = await res.json();
  check("업로드: 200", res.status === 200 && d.ok === true);
  check("업로드: 경로 형식", /^analysis\/\d{8}\/[0-9a-f]{16}\.pdf$/.test(String(d.path)), String(d.path));
  check("업로드: 업로드 URL", String(d.upload_url).includes("/storage/v1/object/upload/sign/analysis-pdf/analysis/"));
  check("업로드: 파일명 보존", d.file_name === "김민정_연애운.pdf");
}

/* 5) 발송 — 정상 */
{
  const h = await load(); reset();
  const res = await h(adminReq({
    action: "send", name: "양은아", email: "buyer@example.com", product: "2027 정미년 신년운세",
    greeting: "", storage_path: "analysis/20261205/aaaa1111.pdf", file_name: "양은아_2027신년운세.pdf",
  }));
  const d = await res.json();
  check("발송: 200", res.status === 200 && d.ok === true, JSON.stringify(d).slice(0, 160));
  check("발송: mail=sent", d.mail === "sent", String(d.mail));
  check("발송: 링크 형식", /^https:\/\/jeopwoldang\.com\/store\/analysis\.html\?d=[0-9a-f]{36}$/.test(String(d.link)), String(d.link));
  check("발송: SMTP 1통", state.mails.length === 1, `mails=${state.mails.length}`);
  check("발송: DB 1행", state.docs.length === 1);
  const row = state.docs[0] ?? {};
  check("발송: 만료 7일", Math.abs(new Date(String(row.expires_at)).getTime() - (Date.now() + 7 * 86400000)) < 60000);
  check("발송: 저장경로 기록", row.storage_path === "analysis/20261205/aaaa1111.pdf");
  check("발송: sent_at 기록", typeof row.sent_at === "string" && row.mail_status === "sent");

  const m = parts(state.mails[0]);
  check("메일: 제목 헤더", m.headers.includes("Subject: ") && /Subject: =\?UTF-8\?B\?/.test(m.headers));
  check("메일: 첨부 없음", !/Content-Disposition: attachment/i.test(state.mails[0]) && !/application\/pdf/i.test(state.mails[0]));
  check("메일: 본문에 링크", m.html.includes(String(d.link)) && m.text.includes(String(d.link)));
  check("메일: 텍스트 파트 7일 안내", m.text.includes("7일간 보관 후 자동 삭제"));

  const list = await h(adminReq({ action: "list" }));
  const ld = await list.json();
  check("목록: 1건", list.status === 200 && Array.isArray(ld.docs) && ld.docs.length === 1);
}

/* 6) 발송 — 테스트 표시 + 반려동물 + 오래된 파일 정리 */
{
  const h = await load(); reset();
  const res = await h(adminReq({
    action: "send", name: "심송이", email: "buyer@example.com", product: "반려동물 사주분석지",
    guide: GUIDE, storage_path: "analysis/20261205/aaaa1111.pdf", file_name: "심송이_반려동물.pdf", test: true,
  }));
  const d = await res.json();
  const m = parts(state.mails[0]);
  const decodedSubject = m.headers.split("\r\n").filter((l) => l.startsWith("Subject: "))[0] ?? "";
  const b64 = /=\?UTF-8\?B\?(.+)\?=/.exec(decodedSubject)?.[1] ?? "";
  check("[테스트] 제목", b64decode(b64).startsWith("[테스트] [접월당]"), b64decode(b64));
  check("발송: is_test 기록", state.docs[0].is_test === true);
  check("발송: guide_used 기록", state.docs[0].guide_used === true);
  check("정리: 7일 지난 날짜 폴더만 삭제", state.deleted.length === 1 && state.deleted[0].length === 1, JSON.stringify(state.deleted));
  check("정리: 오늘 폴더는 유지", !JSON.stringify(state.deleted).includes("20261205"));
  check("발송: cleaned 반환", typeof d.cleaned === "number");
}

/* 7) 발송 — 오류 경로 */
{
  const h = await load(); reset();
  const r1 = await h(adminReq({ action: "send", name: "A", email: "no", product: "재회운", storage_path: "analysis/20261205/aaaa1111.pdf" }));
  check("발송: 잘못된 이메일 400", r1.status === 400 && (await r1.json()).error === "bad_email");
  const r2 = await h(adminReq({ action: "send", name: "", email: "a@b.co", product: "재회운", storage_path: "analysis/20261205/aaaa1111.pdf" }));
  check("발송: 이름 없음 400", r2.status === 400 && (await r2.json()).error === "name_required");
  const r3 = await h(adminReq({ action: "send", name: "A", email: "a@b.co", product: "재회운", storage_path: "analysis/20261205/ffff9999.pdf" }));
  check("발송: 없는 파일 404", r3.status === 404 && (await r3.json()).error === "file_not_found");
  const r4 = await h(adminReq({ action: "send", name: "A", email: "a@b.co", product: "재회운", storage_path: "../../etc/passwd" }));
  check("발송: 경로 검증 400", r4.status === 400 && (await r4.json()).error === "storage_path_required");
  check("오류 경로: 메일 0통", state.mails.length === 0 && state.docs.length === 0);
}

/* 8) SMTP 실패 — 링크·기록은 남기고 mail=failed */
{
  const h = await load(); reset(); state.smtpFail = true;
  const res = await h(adminReq({
    action: "send", name: "양은아", email: "buyer@example.com", product: "재회운",
    storage_path: "analysis/20261205/aaaa1111.pdf", file_name: "x.pdf",
  }));
  const d = await res.json();
  check("SMTP 실패: 200 + mail=failed", res.status === 200 && d.mail === "failed", JSON.stringify(d).slice(0, 160));
  check("SMTP 실패: 링크는 반환", typeof d.link === "string" && d.link.includes("analysis.html?d="));
  check("SMTP 실패: mail_status 기록", state.docs[0].mail_status === "failed");
}

/* 9) 열람(view) — 정상 · 만료 · 없는 토큰 */
{
  const h = await load(); reset();
  const send = await h(adminReq({
    action: "send", name: "양은아", email: "buyer@example.com", product: "2027 정미년 신년운세",
    storage_path: "analysis/20261205/aaaa1111.pdf", file_name: "양은아_신년운세.pdf",
  }));
  const sd = await send.json();
  const tok = new URL(String(sd.link)).searchParams.get("d") ?? "";

  const v = await h(publicReq({ action: "view", d: tok }));
  const vd = await v.json();
  check("열람: 200", v.status === 200 && vd.ok === true, JSON.stringify(vd).slice(0, 160));
  check("열람: Signed URL", String(vd.url).includes("/storage/v1/object/sign/analysis-pdf/analysis/20261205/aaaa1111.pdf?token="));
  check("열람: 다운로드 URL(파일명)", String(vd.download_url).includes("download=" + encodeURIComponent("양은아_신년운세.pdf")));
  check("열람: 7일 남음 안내값", vd.expires_at === sd.expires_at);
  check("열람: open_count 증가", state.docs[0].open_count === 1 && typeof state.docs[0].first_opened_at === "string");
  const v2 = await h(publicReq({ action: "view", d: tok }));
  await v2.json();
  check("열람: 두 번째 방문 open_count=2", state.docs[0].open_count === 2);

  /* 만료 */
  state.docs[0].expires_at = new Date(Date.now() - 1000).toISOString();
  const e = await h(publicReq({ action: "view", d: tok }));
  const ed = await e.json();
  check("만료: 410 expired", e.status === 410 && ed.code === "expired");

  const nf = await h(publicReq({ action: "view", d: "deadbeef" }));
  check("없는 토큰: 404", nf.status === 404 && (await nf.json()).code === "not_found");
  const nt = await h(publicReq({ action: "view" }));
  check("토큰 없음: 400", nt.status === 400 && (await nt.json()).code === "no_token");
}

console.log("\n" + results.join("\n"));
const fails = results.filter((r) => r.startsWith("FAIL"));
console.log(`\n${results.length - fails.length}/${results.length} 통과`);
if (fails.length) Deno.exit(1);
