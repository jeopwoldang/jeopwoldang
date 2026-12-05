// 접월당 蝶月堂 — 카드형 분석지 메일 발송 Edge Function
//
// 관리자센터(store/admin.html)의 「📧 분석지 메일 발송」에서 부릅니다.
//   · PDF는 Supabase Storage(비공개 버킷 analysis-pdf)에 올리고,
//     메일 본문에는 파일을 첨부하지 않고 7일 동안 열리는 열람 링크만 넣습니다.
//   · 열람 링크 → store/analysis.html?d=<토큰> (만료 검사) → Supabase Signed URL(짧은 유효시간)
//
// [관리자 전용 — Authorization: Bearer <관리자 Supabase Auth JWT>]
//   { action: "upload-url", file_name }                   업로드용 서명 URL 발급
//   { action: "preview",  name, product, greeting, guide } 미리보기(발송 안 함)
//   { action: "send",     name, email, product, greeting, guide,
//                         storage_path, file_name, test }  실제 발송
//   { action: "list" }                                     최근 발송 기록
//
// [공개 — 링크를 받은 고객]
//   { action: "view", d: "<토큰>" }  만료 확인 후 짧은 Signed URL 발급(open_count 기록)
//
// 시크릿(기존 payapp-feedback과 같은 이름): MAIL_FROM, SMTP_USER, SMTP_PASS
//   선택: MAIL_FROM_NAME(기본 접월당), SMTP_HOST(smtp.naver.com), SMTP_PORT(465), MAIL_TEST_TO, ADMIN_EMAIL
//   · 네이버 SMTP는 SSL 465(implicit TLS)만 사용합니다. STARTTLS(587)는 지원하지 않습니다.

const SB_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SR = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SB_ANON = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();

const MAIL_FROM = (Deno.env.get("MAIL_FROM") ?? "").trim();
const MAIL_FROM_NAME = (Deno.env.get("MAIL_FROM_NAME") ?? "접월당").trim();
const SMTP_HOST = (Deno.env.get("SMTP_HOST") ?? "smtp.naver.com").trim();
const SMTP_PORT = Number((Deno.env.get("SMTP_PORT") ?? "465").trim()) || 465;
const SMTP_USER = (Deno.env.get("SMTP_USER") ?? MAIL_FROM).trim();
const SMTP_PASS = (Deno.env.get("SMTP_PASS") ?? "").trim();
const MAIL_TEST_TO = (Deno.env.get("MAIL_TEST_TO") ?? "").trim();
const ADMIN_EMAIL = (Deno.env.get("ADMIN_EMAIL") ?? "jeopwoldang@naver.com").trim().toLowerCase();
const mailReady = !!(MAIL_FROM && SMTP_USER && SMTP_PASS);

const SITE_URL = "https://jeopwoldang.com";
const STORE_URL = "https://jeopwoldang.com/store/";
const KAKAO_URL = "https://pf.kakao.com/_ubiBX";
const BANNER_URL = "https://jeopwoldang.com/store/assets/mail_banner.jpg";
const EHLO_NAME = "jeopwoldang.com";

const BUCKET = "analysis-pdf";
const KEEP_DAYS = 7;                 // 분석지 보관(열람) 기간
const SIGN_SECONDS = 900;            // 뷰어가 발급하는 Signed URL 유효시간(15분)
const UPLOAD_SECONDS = 900;          // 업로드용 서명 URL 유효시간
const MAX_PDF_BYTES = 25 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/* ---------- 공통 유틸 ---------- */
function esc(v: unknown) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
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
function b64wrap(s: string) {
  return s.replace(/(.{76})/g, "$1\r\n");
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
function token(bytes = 18) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}
function kstYmd(d = new Date()) {
  const k = new Date(d.getTime() + 9 * 3600000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${k.getUTCFullYear()}${p(k.getUTCMonth() + 1)}${p(k.getUTCDate())}`;
}
function kstDate(iso: string | null | undefined) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const k = new Date(d.getTime() + 9 * 3600000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${k.getUTCFullYear()}.${p(k.getUTCMonth() + 1)}.${p(k.getUTCDate())}`;
}
/* 고객 호칭 — 이름 끝이 '님'이면 한 번만 붙입니다 */
function honorific(name: string) {
  const n = String(name ?? "").trim();
  if (!n) return "고객님";
  return n.endsWith("님") ? n : n + "님";
}

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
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

/* ---------- Storage ---------- */
/* 업로드용 서명 URL — 관리자 브라우저가 이 주소로 PDF를 직접 PUT 합니다(버킷은 비공개). */
async function createUploadUrl(path: string) {
  const res = await fetch(`${SB_URL}/storage/v1/object/upload/sign/${BUCKET}/${path}`, {
    method: "POST",
    headers: { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json" },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok || !data?.url) return null;
  return { url: `${SB_URL}/storage/v1${String(data.url)}`, expires_in: UPLOAD_SECONDS };
}

/* 짧은 유효시간의 다운로드 서명 URL */
async function createSignedUrl(path: string, seconds: number, download?: string) {
  const res = await fetch(`${SB_URL}/storage/v1/object/sign/${BUCKET}/${path}`, {
    method: "POST",
    headers: { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn: seconds }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok || !data?.signedURL) return null;
  const base = `${SB_URL}/storage/v1${String(data.signedURL)}`;
  if (!download) return base;
  return `${base}${base.includes("?") ? "&" : "?"}download=${encodeURIComponent(download)}`;
}

async function fileExists(path: string) {
  const res = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/${path}`, {
    method: "HEAD",
    headers: { apikey: SR, Authorization: "Bearer " + SR },
    signal: AbortSignal.timeout(10000),
  });
  return res.ok;
}

/* 7일이 지난 분석지 파일 정리 — analysis/<YYYYMMDD>/ 아래만 지웁니다. */
async function cleanupOldFiles() {
  const cutoff = kstYmd(new Date(Date.now() - KEEP_DAYS * 86400000));
  const listRes = await fetch(`${SB_URL}/storage/v1/object/list/${BUCKET}`, {
    method: "POST",
    headers: { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json" },
    body: JSON.stringify({ prefix: "analysis", limit: 200, sortBy: { column: "name", order: "asc" } }),
    signal: AbortSignal.timeout(12000),
  });
  const folders = await listRes.json().catch(() => null);
  if (!Array.isArray(folders)) return 0;
  const stale = folders
    .filter((f) => f && typeof f.name === "string" && /^\d{8}$/.test(f.name) && f.name < cutoff)
    .map((f) => f.name as string);
  let removed = 0;
  for (const day of stale) {
    const inner = await fetch(`${SB_URL}/storage/v1/object/list/${BUCKET}`, {
      method: "POST",
      headers: { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json" },
      body: JSON.stringify({ prefix: `analysis/${day}`, limit: 500 }),
      signal: AbortSignal.timeout(12000),
    }).then((r) => r.json()).catch(() => null);
    if (!Array.isArray(inner)) continue;
    const keys = inner.filter((f) => f && f.id).map((f) => `analysis/${day}/${f.name}`);
    if (!keys.length) continue;
    const del = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}`, {
      method: "DELETE",
      headers: { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: keys }),
      signal: AbortSignal.timeout(15000),
    });
    if (del.ok) removed += keys.length;
  }
  return removed;
}

/* ---------- SMTP (네이버 메일 · SSL 465 전용) ---------- */
type SmtpReply = { code: number; text: string };

function smtpSession(conn: Deno.Conn) {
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
      if (/^\d{3} /.test(l)) break;
      if (!/^\d{3}-/.test(l)) break;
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
  return { readReply, write, cmd, close };
}

async function smtpSend(to: string, subject: string, textBody: string, htmlBody: string) {
  if (SMTP_PORT === 25 || SMTP_PORT === 587) throw new Error("smtp_port_needs_starttls:" + SMTP_PORT);
  const conn = await Deno.connectTls({ hostname: SMTP_HOST, port: SMTP_PORT });
  const s = smtpSession(conn);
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

    const boundary = "jwd-" + token(8);
    const msgId = `<${token(12)}@jeopwoldang.com>`;
    const headers = [
      `Date: ${mailDate(new Date())}`,
      `From: ${encodeHeader(MAIL_FROM_NAME)} <${MAIL_FROM}>`,
      `To: <${to}>`,
      `Reply-To: ${MAIL_FROM}`,
      `Subject: ${encodeHeader(subject)}`,
      `Message-ID: ${msgId}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      "X-Mailer: jeopwoldang-analysis",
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
    const message = (headers + "\r\n" + body).replace(/\r\n\./g, "\r\n..");
    await s.write(message + "\r\n.\r\n");
    const fin = await s.readReply(25000);
    if (fin.code !== 250) throw new Error(`end_${fin.code}`);
    try { await s.cmd("QUIT", 2000); } catch { /* ignore */ }
  } finally {
    s.close();
  }
}

/* ---------- 메일 본문 ---------- */
/* 상품명 → 제목 문구. 반려동물만 '반려동물 사주 풀이'로 자연스럽게 바꿉니다. */
function kindOf(product: string) {
  const p = String(product ?? "");
  if (/반려|댕댕|고양이|강아지|펫/i.test(p)) return "반려동물 사주 풀이";
  return "사주 풀이";
}
/* 부제에 쓰는 상품명 — '연애운 (솔로)'처럼 괄호가 붙으면 괄호만 떼어 냅니다 */
function subtitleProduct(product: string) {
  const p = String(product ?? "").trim();
  return p.replace(/\s*\([^)]*\)\s*$/, "") || p;
}
function subjectOf(name: string, product: string) {
  const who = honorific(name);
  const p = subtitleProduct(product);
  if (/반려/.test(p)) return `[접월당] ${who}의 반려동물 사주 분석지가 도착했습니다`;
  const kind = p || "사주";
  return `[접월당] ${who}의 ${kind} 분석지가 도착했습니다`;
}

type MailInput = {
  name: string;
  product: string;
  greeting?: string;
  guide?: string;        // 값이 있으면 회색 [후기 작성 가이드라인] 박스가 들어갑니다
  link: string;          // 7일 열람 링크 (미리보기에서는 '#')
  preview?: boolean;
};

const DEFAULT_GREETING = "기다려 주셔서 감사합니다. 보내주신 생년월일시를 바탕으로 한 줄 한 줄 정성껏 풀어냈습니다. 앞으로 중요한 선택을 앞두고 망설여질 때마다 방향을 잡아주는 든든한 나침반이 되길 바랍니다.";

function buildMail(input: MailInput) {
  const who = honorific(input.name);
  const product = subtitleProduct(input.product);
  const kind = kindOf(input.product);
  const greeting = String(input.greeting ?? "").trim() || DEFAULT_GREETING;
  const guide = String(input.guide ?? "").trim();
  const link = input.preview ? "#" : input.link;

  const subject = subjectOf(input.name, input.product);
  const previewText = `${who}의 ${kind}가 도착했습니다. 7일 동안 열람할 수 있으니 기간 내에 기기에 저장해 주세요.`;
  const greetingHtml = esc(greeting).replace(/\n/g, "<br>");
  const guideHtml = guide ? esc(guide).replace(/\n/g, "<br>") : "";

  const FONT = "'Apple SD Gothic Neo','Malgun Gothic','맑은 고딕',sans-serif";

  const guideBlock = guideHtml ? `
          <tr><td style="padding:26px 0 0">
            <div style="background:#f2f1f3;border-radius:14px;padding:22px 24px;font-family:${FONT};font-size:13.5px;line-height:2;color:#3c3644;text-align:left">
              ${guideHtml}
            </div>
          </td></tr>` : "";

  const html = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f1ef;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;font-size:1px">${esc(previewText)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f1ef">
<tr><td align="center" style="padding:22px 10px 0">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border-radius:18px;overflow:hidden">
    <tr><td style="padding:0;line-height:0">
      <a href="${esc(link)}" style="text-decoration:none"><img src="${BANNER_URL}" width="600" alt="접월당 蝶月堂" style="display:block;width:100%;max-width:600px;height:auto;border:0;outline:none;text-decoration:none"></a>
    </td></tr>
    <tr><td style="padding:30px 26px 0">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr><td align="center">
          <span style="display:inline-block;background:#efeeF0;color:#3a3444;font-family:${FONT};font-size:13px;font-weight:700;letter-spacing:.02em;padding:8px 18px;border-radius:999px">접월당</span>
          <div style="font-family:${FONT};font-size:13.5px;color:#8b8592;margin-top:18px;letter-spacing:-.01em">접월당 蝶月堂 · 1:1 맞춤 ${esc(product || "사주 분석지")}</div>
          <div style="font-family:${FONT};font-size:26px;font-weight:700;color:#1c1a1f;line-height:1.5;letter-spacing:-.03em;margin-top:14px">${esc(who)}의 ${esc(kind)}가 도착했습니다.</div>
          <div style="font-family:${FONT};font-size:14.5px;color:#4a4650;line-height:2.05;margin-top:24px;text-align:center">${greetingHtml}</div>
        </td></tr>${guideBlock}
        <tr><td style="padding:30px 0 0">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr><td align="center">
              <a href="${esc(link)}" style="display:block;background:#1c1a1f;color:#ffffff;text-decoration:none;border-radius:999px;padding:17px 10px;font-family:${FONT};font-size:16px;font-weight:700;letter-spacing:-.01em">내 사주 분석지 열어보기</a>
            </td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:30px 0 0"><div style="height:1px;background:#edebee;font-size:0;line-height:0">&nbsp;</div></td></tr>
        <tr><td style="padding:20px 6px 30px">
          <div style="font-family:${FONT};font-size:12.5px;color:#98939e;line-height:1.9;text-align:center">
            상담·분석에 사용된 개인정보는 발송 후 즉시 파기되며,<br>
            분석지 열람 링크는 7일간 보관 후 자동 삭제됩니다.<br>
            기간 내 꼭 기기에 다운로드 해 소장해주세요.
          </div>
        </td></tr>
      </table>
</td></tr>
<tr><td align="center" style="padding:22px 16px 34px">
  <div style="font-family:${FONT};font-size:11.5px;color:#a29da8;line-height:1.95;text-align:center;max-width:600px">
    달빛 아래 나비가 길을 찾아가듯,<br>
    중요한 순간마다 꺼내 보실 수 있는 작은 이정표가 되기를 바랍니다.<br>
    <span style="color:#8e8a96">© 접월당 蝶月堂</span>
  </div>
</td></tr>
</table>
</body></html>`;

  const text = [
    `${who}, 안녕하세요. 접월당입니다.`,
    "",
    `${who}의 ${kind}가 도착했습니다.`,
    "",
    greeting,
    "",
    ...(guide ? [/^\[후기/.test(guide) ? guide : "[후기 작성 가이드라인]\n" + guide, ""] : []),
    "▶ 내 사주 분석지 열어보기",
    input.preview ? "(미리보기 — 실제 링크는 발송할 때 만들어집니다)" : link,
    "",
    "상담·분석에 사용된 개인정보는 발송 후 즉시 파기되며,",
    "분석지 열람 링크는 7일간 보관 후 자동 삭제됩니다.",
    "기간 내 꼭 기기에 다운로드 해 소장해주세요.",
    "",
    "달빛 아래 나비가 길을 찾아가듯, 중요한 순간마다 꺼내 보실 수 있는 작은 이정표가 되기를 바랍니다.",
    "© 접월당 蝶月堂",
    "",
    `사이트: ${SITE_URL} · 카카오채널: ${KAKAO_URL}`,
  ].join("\n");

  return { subject, html, text };
}

/* ---------- 관리자 인증 ---------- */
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

/* ---------- 요청 처리 ---------- */
async function handleUploadUrl(body: Record<string, unknown>) {
  const raw = String(body.file_name ?? "").trim();
  const day = kstYmd();
  const path = `analysis/${day}/${token(8)}.pdf`;
  const signed = await createUploadUrl(path);
  if (!signed) return json({ ok: false, error: "upload_url_failed" }, 500);
  return json({
    ok: true,
    path,
    upload_url: signed.url,
    expires_in: signed.expires_in,
    file_name: raw || "분석지.pdf",
    max_bytes: MAX_PDF_BYTES,
  });
}

function mailFields(body: Record<string, unknown>) {
  return {
    name: String(body.name ?? "").trim().slice(0, 40),
    product: String(body.product ?? "").trim().slice(0, 60),
    greeting: String(body.greeting ?? "").trim().slice(0, 1200),
    guide: String(body.guide ?? "").trim().slice(0, 2000),
  };
}

async function handlePreview(body: Record<string, unknown>) {
  const f = mailFields(body);
  const mail = buildMail({ ...f, link: "", preview: true });
  return json({ ok: true, subject: mail.subject, html: mail.html, text: mail.text });
}

async function handleSend(body: Record<string, unknown>, who: string) {
  if (!mailReady) return json({ ok: false, error: "mail_not_configured" }, 500);

  const f = mailFields(body);
  const email = validEmail(body.email);
  const storagePath = String(body.storage_path ?? "").trim();
  const fileName = String(body.file_name ?? "").trim().slice(0, 120) || "분석지.pdf";
  const isTest = body.test === true;

  if (!email) return json({ ok: false, error: "bad_email" }, 400);
  if (!f.name) return json({ ok: false, error: "name_required" }, 400);
  if (!storagePath.startsWith("analysis/") || !storagePath.endsWith(".pdf")) {
    return json({ ok: false, error: "storage_path_required" }, 400);
  }
  if (!(await fileExists(storagePath))) return json({ ok: false, error: "file_not_found" }, 404);

  const docToken = token(18);
  const expiresAt = new Date(Date.now() + KEEP_DAYS * 86400000).toISOString();
  const link = `${SITE_URL}/store/analysis.html?d=${docToken}`;

  const ins = await sb("analysis_docs", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify([{
      token: docToken,
      name: f.name,
      email,
      product: f.product,
      file_name: fileName,
      storage_path: storagePath,
      expires_at: expiresAt,
      guide_used: !!f.guide,
      is_test: isTest,
    }]),
  });
  if (!ins.ok || !Array.isArray(ins.data) || !ins.data.length) {
    return json({ ok: false, error: "db_insert_failed", detail: String(ins.data ?? "").slice(0, 200) }, 500);
  }
  const docId = String((ins.data[0] as Record<string, unknown>).id ?? "");

  const to = MAIL_TEST_TO ? validEmail(MAIL_TEST_TO) || email : email;
  const mail = buildMail({ ...f, link });
  const subject = isTest ? `[테스트] ${mail.subject}` : mail.subject;

  let status = "sent", reason = "";
  try {
    await smtpSend(to, subject, mail.text, mail.html);
  } catch (e) {
    status = "failed";
    reason = String((e as Error)?.message ?? e).slice(0, 160);
  }
  await sb(`analysis_docs?id=eq.${encodeURIComponent(docId)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ sent_at: new Date().toISOString(), mail_status: status, mail_reason: reason || null }),
  });

  let cleaned = 0;
  try { cleaned = await cleanupOldFiles(); } catch { /* 정리 실패는 발송에 영향 없음 */ }

  return json({
    ok: true,
    id: docId,
    link,
    expires_at: expiresAt,
    mail: status,
    reason: reason || undefined,
    to,
    test: isTest,
    cleaned,
  });
}

async function handleView(body: Record<string, unknown>, url: URL) {
  const d = String(body.d ?? url.searchParams.get("d") ?? "").trim();
  if (!d) return json({ ok: false, code: "no_token" }, 400);

  const q = await sb(`analysis_docs?token=eq.${encodeURIComponent(d)}&select=id,name,product,file_name,storage_path,expires_at,open_count`);
  const row = Array.isArray(q.data) && q.data.length ? q.data[0] as Record<string, unknown> : null;
  if (!row) return json({ ok: false, code: "not_found" }, 404);

  const expiresAt = String(row.expires_at ?? "");
  const left = new Date(expiresAt).getTime() - Date.now();
  if (!(left > 0)) return json({ ok: false, code: "expired", expires_at: expiresAt }, 410);

  const path = String(row.storage_path ?? "");
  if (!path) return json({ ok: false, code: "no_file" }, 404);
  const seconds = Math.max(60, Math.min(SIGN_SECONDS, Math.floor(left / 1000)));

  const inline = await createSignedUrl(path, seconds);
  if (!inline) return json({ ok: false, code: "sign_failed" }, 500);
  const download = await createSignedUrl(path, seconds, String(row.file_name ?? "분석지.pdf"));

  const now = new Date().toISOString();
  await sb(`analysis_docs?id=eq.${encodeURIComponent(String(row.id))}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      open_count: (Number(row.open_count ?? 0) || 0) + 1,
      last_opened_at: now,
      ...(Number(row.open_count ?? 0) ? {} : { first_opened_at: now }),
    }),
  }).catch(() => null);

  return json({
    ok: true,
    url: inline,
    download_url: download,
    file_name: String(row.file_name ?? "분석지.pdf"),
    name: String(row.name ?? ""),
    product: String(row.product ?? ""),
    expires_at: expiresAt,
    seconds,
  });
}

async function handleList() {
  const q = await sb("analysis_docs?select=id,token,name,email,product,file_name,expires_at,created_at,sent_at,mail_status,is_test,open_count,last_opened_at&order=created_at.desc&limit=40");
  const rows = Array.isArray(q.data) ? q.data : [];
  return json({ ok: true, docs: rows });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);

  let body: Record<string, unknown> = {};
  if (req.method === "POST") {
    try {
      const raw = await req.text();
      if (raw) body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "bad_json" }, 400);
    }
  }
  const action = String(body.action ?? url.searchParams.get("action") ?? "view");

  /* 공개 — 링크를 받은 고객의 열람 */
  if (action === "view" || action === "open") {
    try { return await handleView(body, url); }
    catch (e) { return json({ ok: false, code: "error", message: String((e as Error)?.message ?? e).slice(0, 160) }, 500); }
  }

  /* 이하 관리자 전용 */
  const auth = await verifyAdmin(req);
  if (!auth.ok) return json({ ok: false, error: "unauthorized", reason: auth.reason }, 401);

  try {
    switch (action) {
      case "upload-url": return await handleUploadUrl(body);
      case "preview": return await handlePreview(body);
      case "send": return await handleSend(body, auth.who);
      case "list": return await handleList();
      case "ping":
        return json({ ok: true, mail_ready: mailReady, keep_days: KEEP_DAYS, bucket: BUCKET, who: auth.who, banner: BANNER_URL });
      default: return json({ ok: false, error: "unknown_action", action }, 400);
    }
  } catch (e) {
    return json({ ok: false, error: "server_error", message: String((e as Error)?.message ?? e).slice(0, 200) }, 500);
  }
});
