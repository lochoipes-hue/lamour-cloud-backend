import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createRenderServer } from '../server/index.mjs';
import { createPostgresStores, buildPgPoolConfig } from '../server/stores.mjs';

const MASTER_ADMIN_PASS_SHA256 = 'd54ddb187125b418d32c2e86b7706ffe729d53d6ef56222411145e583e7f75bd';

async function createHttpInvoker(app) {
  // Prefer real TCP loopback; if sandbox blocks loopback sockets (EACCES), fall back to real Node stream dispatch
  try {
    const { port } = await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${port}`;
    await fetch(`${base}/health`);
    return {
      mode: 'tcp-live',
      async request(relUrl, init = {}) {
        return await fetch(`${base}${relUrl}`, init);
      },
    };
  } catch (err) {
    const code = err?.cause?.code || err?.code || '';
    if (code !== 'EACCES' && code !== 'EPERM') throw err;
    return {
      mode: 'in-process-stream',
      async request(relUrl, init = {}) {
        const method = String(init.method || 'GET').toUpperCase();
        const headers = {};
        for (const [k, v] of Object.entries(init.headers || {})) {
          headers[k.toLowerCase()] = String(v);
        }
        if (!headers.host) headers.host = '127.0.0.1:3000';

        let rawBody = Buffer.alloc(0);
        if (init.body !== undefined && init.body !== null) {
          if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
            const serial = new Response(init.body);
            headers['content-type'] = serial.headers.get('content-type');
            rawBody = Buffer.from(await serial.arrayBuffer());
          } else if (Buffer.isBuffer(init.body)) {
            rawBody = init.body;
          } else if (init.body instanceof Uint8Array) {
            rawBody = Buffer.from(init.body);
          } else {
            rawBody = Buffer.from(String(init.body), 'utf8');
          }
          headers['content-length'] = String(rawBody.length);
        }

        const nodeReq = Readable.from(rawBody.length ? [rawBody] : []);
        nodeReq.method = method;
        nodeReq.url = relUrl;
        nodeReq.headers = headers;

        let resStatus = 200;
        let resHeaders = new Headers();
        const chunks = [];
        let finishResolve;
        const done = new Promise(r => { finishResolve = r; });

        const nodeRes = {
          writeHead(status, hdrs = {}) {
            resStatus = status;
            resHeaders = new Headers();
            for (const [k, v] of Object.entries(hdrs)) {
              if (v !== undefined) resHeaders.set(k, String(v));
            }
          },
          end(data) {
            if (data !== undefined && data !== null) {
              chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
            }
            finishResolve();
          },
        };

        await app.handleNodeRequest(nodeReq, nodeRes);
        await done;
        const outBuf = Buffer.concat(chunks);
        return {
          status: resStatus,
          ok: resStatus >= 200 && resStatus < 300,
          headers: resHeaders,
          async json() { return JSON.parse(outBuf.toString('utf8')); },
          async text() { return outBuf.toString('utf8'); },
          async arrayBuffer() { return outBuf.buffer.slice(outBuf.byteOffset, outBuf.byteOffset + outBuf.byteLength); },
        };
      },
    };
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

let passed = 0;
function ok(label) {
  passed++;
  console.log(`[PASS] ${label}`);
}

function makeInMemoryPgPool({ failInitialQueries = 0 } = {}) {
  const rows = new Map(); // `${store_name}::${item_key}` -> { json_data, binary_data, metadata, updated_at }
  const sqlLog = [];
  let remainingFailures = failInitialQueries;
  const emitter = new EventEmitter();
  emitter.sqlLog = sqlLog;
  emitter.query = async (sql, params = []) => {
    const s = String(sql).trim();
    sqlLog.push({ sql: s, params });
    if (remainingFailures > 0) {
      remainingFailures--;
      throw new Error('ECONNRESET: Neon compute waking from auto-suspend');
    }
    if (/^CREATE\s+(TABLE|INDEX)/i.test(s)) {
      return { rows: [] };
    }
    if (/^SELECT\s+json_data,\s*binary_data/i.test(s)) {
      const rec = rows.get(`${params[0]}::${params[1]}`);
      return { rows: rec ? [{ json_data: rec.json_data, binary_data: rec.binary_data }] : [] };
    }
    if (/^SELECT\s+binary_data,\s*metadata/i.test(s)) {
      const rec = rows.get(`${params[0]}::${params[1]}`);
      return { rows: rec ? [{ binary_data: rec.binary_data, metadata: rec.metadata }] : [] };
    }
    if (/^INSERT\s+INTO\s+lamour_kv_store\s*\(store_name,\s*item_key,\s*json_data/i.test(s)) {
      const k = `${params[0]}::${params[1]}`;
      const prev = rows.get(k) || { json_data: null, binary_data: null, metadata: {} };
      rows.set(k, {
        ...prev,
        json_data: JSON.parse(params[2]),
        updated_at: new Date().toISOString(),
      });
      return { rows: [] };
    }
    if (/^INSERT\s+INTO\s+lamour_kv_store\s*\(store_name,\s*item_key,\s*binary_data/i.test(s)) {
      const k = `${params[0]}::${params[1]}`;
      const prev = rows.get(k) || { json_data: null, binary_data: null, metadata: {} };
      rows.set(k, {
        ...prev,
        binary_data: Buffer.from(params[2]),
        metadata: JSON.parse(params[3]),
        updated_at: new Date().toISOString(),
      });
      return { rows: [] };
    }
    if (/^DELETE\s+FROM\s+lamour_kv_store/i.test(s)) {
      rows.delete(`${params[0]}::${params[1]}`);
      return { rows: [] };
    }
    if (/^SELECT\s+item_key,\s*updated_at/i.test(s)) {
      const storeName = params[0];
      const likePattern = String(params[1] || '%');
      const rawPrefix = likePattern.endsWith('%') ? likePattern.slice(0, -1) : likePattern;
      const prefix = rawPrefix.replace(/\\([%_\\])/g, '$1');
      const matched = [];
      for (const [k, rec] of rows.entries()) {
        const idx = k.indexOf('::');
        const sn = k.slice(0, idx);
        const ik = k.slice(idx + 2);
        if (sn === storeName && ik.startsWith(prefix)) {
          matched.push({ item_key: ik, updated_at: rec.updated_at });
        }
      }
      return { rows: matched };
    }
    throw new Error(`Unhandled SQL in mock pool: ${s}`);
  };
  emitter.end = async () => {};
  return emitter;
}

function makeMockBlobStore() {
  const map = new Map();
  return {
    async get(key, opts = {}) {
      if (!map.has(key)) return null;
      const rec = map.get(key);
      if (opts.type === 'json') return JSON.parse(JSON.stringify(rec.val));
      return rec.val;
    },
    async getWithMetadata(key) {
      if (!map.has(key)) return null;
      const rec = map.get(key);
      return { data: rec.val, metadata: rec.metadata || {} };
    },
    async set(key, val, opts = {}) {
      map.set(key, { val, metadata: opts.metadata || {} });
      return { modified: true };
    },
    async setJSON(key, val) {
      map.set(key, { val: JSON.parse(JSON.stringify(val)), metadata: {} });
      return { modified: true };
    },
    async delete(key) {
      map.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const blobs = [];
      for (const k of map.keys()) {
        if (k.startsWith(prefix)) blobs.push({ key: k, etag: 'e1' });
      }
      return { blobs };
    },
  };
}

const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lamour-render-test-'));

// Set test env vars (cleaned up in finally)
const prevEnv = {
  SEPAY_API_KEY: process.env.SEPAY_API_KEY,
  FRONTEND_URL: process.env.FRONTEND_URL,
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
  FACEBOOK_APP_ID: process.env.FACEBOOK_APP_ID,
  FACEBOOK_APP_SECRET: process.env.FACEBOOK_APP_SECRET,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  BREVO_API_KEY: process.env.BREVO_API_KEY,
  ESMS_API_KEY: process.env.ESMS_API_KEY,
  ESMS_SECRET_KEY: process.env.ESMS_SECRET_KEY,
  TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER: process.env.TWILIO_FROM_NUMBER,
  OTP_EMAIL_WEBHOOK_URL: process.env.OTP_EMAIL_WEBHOOK_URL,
  OTP_SMS_WEBHOOK_URL: process.env.OTP_SMS_WEBHOOK_URL,
  STRICT_OTP_GATEWAY: process.env.STRICT_OTP_GATEWAY,
};

delete process.env.RESEND_API_KEY;
delete process.env.BREVO_API_KEY;
delete process.env.ESMS_API_KEY;
delete process.env.ESMS_SECRET_KEY;
delete process.env.TWILIO_ACCOUNT_SID;
delete process.env.TWILIO_AUTH_TOKEN;
delete process.env.TWILIO_FROM_NUMBER;
delete process.env.OTP_EMAIL_WEBHOOK_URL;
delete process.env.OTP_SMS_WEBHOOK_URL;
delete process.env.STRICT_OTP_GATEWAY;
process.env.SEPAY_API_KEY = 'sepay_render_secret_test_12345';
process.env.FRONTEND_URL = 'https://lamour-thiep-cuoi.vercel.app';
process.env.ALLOWED_ORIGINS = 'https://cuoi.customdomain.vn';
process.env.FACEBOOK_APP_ID = '112233445566';
process.env.FACEBOOK_APP_SECRET = 'fb_secret_test';
process.env.GOOGLE_CLIENT_ID = '12345.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'google_secret_test';

let app1 = null;
let app2 = null;
let appEphemeral = null;

try {
  // =========================================================================
  // SUITE 1: Live Render HTTP Server + Disk Persistence Across Restarts
  // =========================================================================
  let capturedAiPrompt = '';
  const mockAiClient = {
    models: {
      async generateContent({ config }) {
        capturedAiPrompt = config?.systemInstruction || '';
        return { text: 'Chào bạn! Sinh năm 1996 mệnh Thủy rất hợp mẫu Dạ Tiệc Ánh Sao hoặc Lụa Trắng Tối Giản.' };
      },
    },
  };

  app1 = await createRenderServer({ dataDir: tmpDataDir, isRender: true, aiClient: mockAiClient });
  const client1 = await createHttpInvoker(app1);
  console.log(`[INFO] Transport mode for Render HTTP test: ${client1.mode}`);

  // 1.1 Health endpoints (GET & HEAD for UptimeRobot / Render)
  let res = await client1.request('/health');
  assert.equal(res.status, 200);
  let json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.engine, 'render-disk-v14');
  assert.equal(json.persistent, true);
  res = await client1.request('/healthz', { method: 'HEAD' });
  assert.equal(res.status, 200);
  res = await client1.request('/');
  assert.equal(res.status, 200);
  ok('Render /health, HEAD /healthz, and / endpoints return 200 cleanly');

  // 1.2 Unknown route returns 404 JSON + malformed Host / protocol-relative URL DoS hardening
  res = await client1.request('/nonexistent');
  assert.equal(res.status, 404);
  res = await client1.request('//evil.example.com/api?action=ping');
  assert.equal(res.status, 404);
  res = await client1.request('/\\evil.example.com/api?action=ping');
  assert.equal(res.status, 404);
  res = await client1.request('/health', {
    headers: { 'X-Forwarded-Host': 'bad host name', 'X-Forwarded-Proto': 'https', Host: 'invalid:port:extra' },
  });
  assert.equal(res.status, 200);
  res = await client1.request('/health', {
    method: 'OPTIONS',
    headers: { Origin: 'https://lamour-thiep-cuoi.vercel.app' },
  });
  assert.equal(res.status, 204);
  ok('Unknown route returns 404 JSON & malformed Host/X-Forwarded-Host/protocol-relative URLs never crash server');

  // 1.3 CORS preflight & Reverse Proxy HTTPS detection for Vercel + Custom Domain
  res = await client1.request('/api?action=booking_submit', {
    method: 'OPTIONS',
    headers: { Origin: 'https://lamour-thiep-cuoi.vercel.app' },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://lamour-thiep-cuoi.vercel.app');

  res = await client1.request('/api?action=ping', {
    headers: {
      Origin: 'https://preview-abc123.vercel.app',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'lamour-cloud-backend.onrender.com',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://preview-abc123.vercel.app');
  json = await res.json();
  assert.equal(json.engine, 'render-disk-v14');
  assert.equal(json.persistent, true);
  assert.equal(json.paymentWebhookUrl, 'https://lamour-cloud-backend.onrender.com/api?action=payment_webhook');
  assert.equal(json.oauth.facebookCallbackUrl, 'https://lamour-cloud-backend.onrender.com/api?action=oauth_facebook_callback');
  assert.equal(json.oauth.googleCallbackUrl, 'https://lamour-cloud-backend.onrender.com/api?action=oauth_google_callback');

  res = await client1.request('/api?action=ping', {
    headers: { Origin: 'https://cuoi.customdomain.vn' },
  });
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://cuoi.customdomain.vn');
  ok('CORS allows *.vercel.app & ALLOWED_ORIGINS, and X-Forwarded-Proto builds HTTPS webhook/OAuth URLs');

  // 1.4 Seed DB & Verify Master Admin hash integrity + passwordSha256 auth path (zero plaintext master password!)
  res = await client1.request('/api?action=init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      settings: { brandName: "L'Amour Atelier", hotline: '0354 248 177' },
      templates: [{ id: 'tpl_1', name: 'Nhung Đỏ Cổ Điển', design: {} }],
      invitations: [],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).seeded, true);

  // Verify master admin record seeded with exact SHA-256 hash & rejects wrong password
  const seededAuth = await app1.runtime.stores.dataStore.get('auth', { type: 'json' });
  const masterAdmin = seededAuth.users.find(u => u.email === 'lochoipes@gmail.com');
  assert.ok(masterAdmin && masterAdmin.role === 'admin');
  assert.equal(masterAdmin.passwordSha256, MASTER_ADMIN_PASS_SHA256);

  res = await client1.request('/api?action=auth_login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'lochoipes@gmail.com', password: 'WrongPassword', loginMethod: 'gmail' }),
  });
  assert.equal(res.status, 401);

  // Exercise exact passwordSha256 admin login path using an ephemeral test-only admin account
  const testAdminPass = 'TestStudioOnly#2026';
  const testAdminSha = crypto.createHash('sha256').update(`lamour_v6:${testAdminPass}`).digest('hex');
  seededAuth.users.push({
    id: 'usr_test_admin',
    role: 'admin',
    provider: 'gmail',
    name: 'Test Admin',
    email: 'testadmin@gmail.com',
    phone: '0912345678',
    emailVerified: true,
    passwordSha256: testAdminSha,
    createdAt: new Date().toISOString(),
  });
  await app1.runtime.stores.dataStore.setJSON('auth', seededAuth);

  res = await client1.request('/api?action=auth_login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'testadmin@gmail.com', password: testAdminPass, loginMethod: 'gmail' }),
  });
  assert.equal(res.status, 200);
  const adminLogin = await res.json();
  assert.equal(adminLogin.user.role, 'admin');
  const adminToken = adminLogin.token;
  // Verify automatic brand migration (L'Amour / L'Amour Atelier -> DaiLo Wedding, incl. admin.name!) & public_store secret hygiene
  const rawCoreCheck = await app1.runtime.stores.dataStore.get('core', { type: 'json' });
  rawCoreCheck.settings.otpEmailWebhookUrl = 'https://hooks.internal.example/email-secret';
  rawCoreCheck.settings.otpSmsWebhookUrl = 'https://hooks.internal.example/sms-secret';
  rawCoreCheck.chatbotConfig = {
    ...(rawCoreCheck.chatbotConfig || {}),
    greeting: "Chào mừng đến với L'Amour",
    fallbackReply: "Liên hệ L'Amour Atelier ngay!",
  };
  await app1.runtime.stores.dataStore.setJSON('core', rawCoreCheck);
  const rawAuthCheck = await app1.runtime.stores.dataStore.get('auth', { type: 'json' });
  const admRecCheck = rawAuthCheck.users.find(u => u.email === 'lochoipes@gmail.com');
  admRecCheck.name = "Quản Trị Viên L'Amour";
  await app1.runtime.stores.dataStore.setJSON('auth', rawAuthCheck);

  res = await client1.request('/api?action=public_store');
  assert.equal(res.status, 200);
  const pubStoreJson = await res.json();
  assert.equal(pubStoreJson.settings.brandName, 'DaiLo Wedding', 'Existing L\'Amour Atelier DB must auto-migrate to DaiLo Wedding');
  assert.equal(pubStoreJson.chatbotConfig.greeting, 'Chào mừng đến với DaiLo Wedding');
  assert.equal(pubStoreJson.chatbotConfig.fallbackReply, 'Liên hệ DaiLo Wedding ngay!');
  assert.equal(pubStoreJson.settings.otpEmailWebhookUrl, undefined, 'public_store must NEVER expose otpEmailWebhookUrl');
  assert.equal(pubStoreJson.settings.otpSmsWebhookUrl, undefined, 'public_store must NEVER expose otpSmsWebhookUrl');
  assert.equal(pubStoreJson.oauth.facebookConfigured, true);
  assert.equal(pubStoreJson.oauth.googleConfigured, true);
  assert.equal(pubStoreJson.oauth.gmailOtpEnabled, true);
  assert.equal(pubStoreJson.oauth.phoneOtpEnabled, true);
  const migratedAuthCheck = await app1.runtime.stores.dataStore.get('auth', { type: 'json' });
  assert.equal(
    migratedAuthCheck.users.find(u => u.email === 'lochoipes@gmail.com').name,
    'Quản Trị Viên DaiLo Wedding',
    'Existing admin.name must auto-migrate from L\'Amour to DaiLo Wedding and persist'
  );

  // Restore webhook URLs empty so default fallback OTP tests run deterministically
  const corePostMig = await app1.runtime.stores.dataStore.get('core', { type: 'json' });
  corePostMig.settings.otpEmailWebhookUrl = '';
  corePostMig.settings.otpSmsWebhookUrl = '';
  await app1.runtime.stores.dataStore.setJSON('core', corePostMig);

  ok('Render backend seeds DB, auto-migrates brand & admin name to DaiLo Wedding, hides webhook secrets & authenticates Admin');

  // 1.5 Cross-Origin OAuth Start + Open-Redirect Defense on returnTo
  res = await client1.request(
    `/api?action=oauth_facebook_start&returnTo=${encodeURIComponent('https://preview-xyz.vercel.app/')}`,
    {
      redirect: 'manual',
      headers: {
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'lamour-cloud-backend.onrender.com',
      },
    }
  );
  assert.equal(res.status, 302);
  const fbLoc = res.headers.get('location');
  assert.ok(fbLoc.startsWith('https://www.facebook.com/v21.0/dialog/oauth?'));
  assert.ok(fbLoc.includes(encodeURIComponent('https://lamour-cloud-backend.onrender.com/api?action=oauth_facebook_callback')));
  const fbState = new URL(fbLoc).searchParams.get('state');
  assert.ok(fbState);

  // Simulate user cancelling Facebook OAuth -> must redirect back to Vercel preview URL (NOT Render!)
  res = await client1.request(`/api?action=oauth_facebook_callback&state=${fbState}&error=access_denied`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location').startsWith('https://preview-xyz.vercel.app/?oauth_error='));

  // Untrusted evil.com returnTo MUST be rejected and fall back to FRONTEND_URL (no open redirect!)
  res = await client1.request(
    `/api?action=oauth_google_start&returnTo=${encodeURIComponent('https://evil-phish.example.com/steal')}`,
    { redirect: 'manual' }
  );
  assert.equal(res.status, 302);
  const gState = new URL(res.headers.get('location')).searchParams.get('state');
  res = await client1.request(`/api?action=oauth_google_callback&state=${gState}&error=access_denied`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  const gErrLoc = res.headers.get('location');
  assert.ok(gErrLoc.startsWith('https://lamour-thiep-cuoi.vercel.app/?oauth_error='));
  assert.ok(new URL(gErrLoc).searchParams.get('oauth_error').includes('hủy đăng nhập Google'));
  const authAfterCancel = await app1.runtime.stores.dataStore.get('auth', { type: 'json' });
  assert.equal(authAfterCancel.oauthStates[gState], undefined, 'Google OAuth cancel must prune consumed state');
  ok('Cross-origin OAuth redirects back to Vercel, prunes cancel state & blocks untrusted open-redirect domains');

  // 1.6 Strict 10-digit VN phone booking + Concurrent Isolated Chat Threads + Gemini AI Agent
  res = await client1.request('/api?action=booking_submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://lamour-thiep-cuoi.vercel.app' },
    body: JSON.stringify({ name: 'Sai SĐT', phone: '091234567', date: '2026-12-20' }),
  });
  assert.equal(res.status, 400);

  const [bkRes, ch1Res, ch2Res] = await Promise.all([
    client1.request('/api?action=booking_submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://lamour-thiep-cuoi.vercel.app' },
      body: JSON.stringify({ name: 'Nguyễn Minh Quân', phone: '0354248177', date: '2026-12-25', timeSlot: '19:30' }),
    }),
    client1.request('/api?action=chat_send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 'th_vercel_1', name: 'Khách A', text: 'Chú rể sinh năm 1996 hợp màu gì?', mode: 'bot', deferBot: true }),
    }),
    client1.request('/api?action=chat_send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 'th_vercel_2', name: 'Khách B', phone: '0987654321', text: 'Gặp quản lý', mode: 'direct' }),
    }),
  ]);
  assert.equal(bkRes.status, 200);
  assert.equal(ch1Res.status, 200);
  assert.equal(ch2Res.status, 200);

  // Trigger Gemini AI Agent on th_vercel_1
  res = await client1.request('/api?action=chat_ai_reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ threadId: 'th_vercel_1', text: 'Chú rể sinh năm 1996 hợp màu gì?' }),
  });
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.committed, true);
  assert.equal(json.aiPowered, true);
  assert.ok(capturedAiPrompt.includes('1996') && capturedAiPrompt.includes('Thủy'));
  assert.ok(capturedAiPrompt.includes('DaiLo Wedding'), 'AI Agent system prompt must reflect DaiLo Wedding brand');
  ok('Concurrent bookings, live chat threads & Gemini AI Ngũ Hành Agent succeed over live HTTP');

  // 1.7 Real VietQR Payment + SePay Webhook (including UTF-8 multibyte auth header safety!) + Multipart Media Upload
  res = await client1.request('/api?action=payment_create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://lamour-thiep-cuoi.vercel.app' },
    body: JSON.stringify({
      name: 'Trần Hoàng Nam',
      phone: '0987654321',
      templateId: 'tpl_1',
      packageId: 'pkg_standard',
      packageName: 'Gói Tiêu Chuẩn',
      amount: 189000,
    }),
  });
  assert.equal(res.status, 200);
  const payData = await res.json();
  const payCode = payData.payment.code;
  assert.ok(payCode.startsWith('DAILO'), `New payment codes must start with DAILO (got ${payCode})`);
  const invId = payData.invitationId;
  const clientToken = payData.clientToken;

  // Regression test: client_update with same templateId MUST preserve custom design colors
  const coreBeforeUpdate = await app1.runtime.stores.dataStore.get('core', { type: 'json' });
  const targetInv = coreBeforeUpdate.invitations.find(i => i.id === invId);
  targetInv.design = { ...(targetInv.design || {}), primaryColor: '#123456', accentColor: '#abcdef' };
  await app1.runtime.stores.dataStore.setJSON('core', coreBeforeUpdate);

  res = await client1.request(`/api?action=client_update&id=${invId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Token': clientToken },
    body: JSON.stringify({
      templateId: targetInv.templateId,
      content: { ...(targetInv.content || {}), groomName: 'Hoàng Nam Updated', heroPhoto: '/api?action=media&key=med_unpaid_secret', gallery: ['/api?action=media&key=med_unpaid_1'] },
    }),
  });
  assert.equal(res.status, 200);
  const updatedInvJson = await res.json();
  assert.equal(updatedInvJson.invitation.content.groomName, 'Hoàng Nam Updated');
  assert.equal(updatedInvJson.invitation.design.primaryColor, '#123456', 'client_update must NOT overwrite custom design when templateId is unchanged');

  // Unpaid draft guest bypass defense: public ?mode=guest MUST return 403 (paymentRequired) before payment,
  // while ?blank=1 strips all personal photos & Admin token still previews cleanly!
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${invId}`);
  assert.equal(res.status, 403, 'Unpaid draft MUST NOT be publicly accessible via mode=guest');
  const unpaidGuestJson = await res.json();
  assert.equal(unpaidGuestJson.paymentRequired, true);

  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${invId}&blank=1`);
  assert.equal(res.status, 200, 'blank=1 layout preview is allowed without leaking personal photos');
  const blankGuestJson = await res.json();
  assert.equal(blankGuestJson.invitation.content.heroPhoto, '');
  assert.deepEqual(blankGuestJson.invitation.content.gallery, []);

  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${invId}`, {
    headers: { 'X-Auth-Token': adminToken },
  });
  assert.equal(res.status, 200, 'Admin can preview unpaid draft via mode=guest');

  // Customer bypass defense: non-admin MUST NOT unlock unpaid invitation via checkout_complete or payment_confirm_demo!
  res = await client1.request(`/api?action=checkout_complete&id=${invId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Token': clientToken },
    body: JSON.stringify({ name: 'Bypass Tester', phone: '0987654321', packageId: 'pkg_standard', amount: 189000 }),
  });
  assert.equal(res.status, 403, 'checkout_complete must strictly reject non-admin customer bypass with 403');

  res = await client1.request('/api?action=payment_confirm_demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Token': clientToken },
    body: JSON.stringify({ code: payCode, clientToken }),
  });
  assert.equal(res.status, 403, 'payment_confirm_demo must strictly reject non-admin customer bypass with 403');

  // Verify invitation is still pending before authentic SePay webhook
  res = await client1.request(`/api?action=payment_status&code=${payCode}`);
  assert.equal((await res.json()).status, 'pending');

  // Multibyte UTF-8 key of same JS string length must return 401 (NEVER crash with 500 RangeError!)
  const multibyteBadKey = 'é'.repeat(process.env.SEPAY_API_KEY.length);
  res = await client1.request('/api?action=payment_webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Apikey ${multibyteBadKey}` },
    body: JSON.stringify({ transferType: 'in', transferAmount: 189000, content: payCode }),
  });
  assert.equal(res.status, 401);

  // Authentic SePay MB Bank webhook unlocks invitation automatically
  res = await client1.request('/api?action=payment_webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Apikey ${process.env.SEPAY_API_KEY}` },
    body: JSON.stringify({
      gateway: 'MBBank',
      transferType: 'in',
      transferAmount: 189000,
      content: `MBVCB ${payCode} GD888`,
      referenceCode: 'FT2611260001',
      accountNumber: '0354248177',
    }),
  });
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.matched[0].status, 'paid');

  // After payment: public mode=guest now unlocks with full invitation & heroPhoto!
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${invId}`);
  assert.equal(res.status, 200, 'Paid invitation must be publicly viewable via mode=guest');
  assert.equal((await res.json()).invitation.content.heroPhoto, '/api?action=media&key=med_unpaid_secret');

  // 1.7b Trial Share Link + Revoke/Rotate + Admin Lock + Auto-Expiry Enforcement!
  res = await client1.request('/api?action=customer_create_invitation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({
      templateId: 'trial-1d-lua-trang',
      trialDays: 1,
      title: 'Thiệp Dùng Thử 1 Ngày',
      content: { groomName: 'An', brideName: 'Bình', heroPhoto: '/api?action=media&key=med_trial_1', gallery: [] },
    }),
  });
  assert.equal(res.status, 200);
  const createdTrial = await res.json();
  const trialId = createdTrial.invitation.id;
  const trialClientTok = createdTrial.invitation.clientToken;
  const trialTs1 = createdTrial.invitation.trial?.shareCode;
  assert.ok(trialTs1 && trialTs1.startsWith('tr_'), 'Trial invitation must include revocable shareCode');

  // Bare ?role=guest without ts must be rejected (403 linkRevoked)
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}`);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).linkRevoked, true);

  // Valid ts allows viewing active trial (without leaking shareCode back)
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}&ts=${trialTs1}`);
  assert.equal(res.status, 200);
  const okTrialData = await res.json();
  assert.equal(okTrialData.invitation.trial.shareCode, undefined);

  // Client revokes/rotates link -> old ts immediately fails 403, new ts succeeds 200
  res = await client1.request(`/api?action=trial_link_control&id=${trialId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Token': trialClientTok },
    body: JSON.stringify({ op: 'revoke' }),
  });
  assert.equal(res.status, 200);
  const trialTs2 = (await res.json()).trial.shareCode;
  assert.notEqual(trialTs2, trialTs1);
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}&ts=${trialTs1}`);
  assert.equal(res.status, 403, 'Revoked old trial link must return 403');
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}&ts=${trialTs2}`);
  assert.equal(res.status, 200, 'Fresh rotated trial link must return 200');

  // Admin locks trial link -> guest blocked 403 AND customer CANNOT self-unlock (403)!
  res = await client1.request(`/api?action=trial_link_control&id=${trialId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({ op: 'lock' }),
  });
  assert.equal(res.status, 200);
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}&ts=${trialTs2}`);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).linkRevoked, true);
  res = await client1.request(`/api?action=trial_link_control&id=${trialId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Client-Token': trialClientTok },
    body: JSON.stringify({ op: 'unlock' }),
  });
  assert.equal(res.status, 403, 'Customer must NEVER override Admin trial lock');

  // Admin unlocks -> fresh rotated link works; expired trial automatically locks 403 trialExpired!
  res = await client1.request(`/api?action=trial_link_control&id=${trialId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({ op: 'unlock' }),
  });
  assert.equal(res.status, 200);
  const trialTs3 = (await res.json()).trial.shareCode;
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}&ts=${trialTs3}`);
  assert.equal(res.status, 200);

  // Simulate expiration -> automatically locked with trialExpired=true and zero leaked photos!
  const coreForExp = await app1.runtime.stores.dataStore.get('core', { type: 'json' });
  const expInv = coreForExp.invitations.find(i => i.id === trialId);
  expInv.trial.expiresAt = new Date(Date.now() - 60000).toISOString();
  await app1.runtime.stores.dataStore.setJSON('core', coreForExp);
  res = await client1.request(`/api?action=get_invitation&mode=guest&id=${trialId}&ts=${trialTs3}`);
  assert.equal(res.status, 403);
  const expJson = await res.json();
  assert.equal(expJson.trialExpired, true);
  assert.equal(expJson.invitation, undefined);
  ok('Trial share links, revoke/rotate, Admin lock anti-override & automatic expiry lock all verified');

  // Upload real PNG binary over multipart/form-data!
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
  const form = new FormData();
  form.append('file', new Blob([fakePng], { type: 'image/png' }), 'wedding-cover.png');
  res = await client1.request(`/api?action=upload&id=${invId}`, {
    method: 'POST',
    headers: { 'X-Client-Token': clientToken },
    body: form,
  });
  assert.equal(res.status, 200);
  const uploadJson = await res.json();
  assert.ok(uploadJson.url.startsWith('/api?action=media&key=med_'));

  // Stored XSS defense: uploading SVG or HTML must be rejected with 400!
  for (const [badMime, badName, badContent] of [
    ['image/svg+xml', 'xss.svg', '<svg onload=alert(1)></svg>'],
    ['text/html', 'evil.html', '<script>alert(1)</script>'],
  ]) {
    const badForm = new FormData();
    badForm.append('file', new Blob([badContent], { type: badMime }), badName);
    res = await client1.request(`/api?action=upload&id=${invId}`, {
      method: 'POST',
      headers: { 'X-Client-Token': clientToken },
      body: badForm,
    });
    assert.equal(res.status, 400, `Upload must reject dangerous MIME ${badMime}`);
  }

  // Oversized body (>6MB) returns clean 413 instead of crashing server
  const hugeBody = Buffer.alloc(6 * 1024 * 1024 + 512, 0x41);
  res = await client1.request(`/api?action=upload&id=${invId}`, {
    method: 'POST',
    headers: { 'X-Client-Token': clientToken, 'Content-Type': 'application/octet-stream' },
    body: hugeBody,
  });
  assert.equal(res.status, 413);
  ok('SePay webhook (UTF-8 safe), multipart PNG upload, XSS MIME rejection & 413 body cap all verified');

  // 1.7c Persistent Admin Global Announcements (Auth guard, XSS URL strip, pinning, public_store + persistence across restart!)
  res = await client1.request('/api?action=admin_announcement_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Unauthorized', content: 'Must fail' }),
  });
  assert.equal(res.status, 401, 'Unauthenticated announcement save must return 401');

  res = await client1.request('/api?action=admin_announcement_toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'ann_missing', field: 'active' }),
  });
  assert.equal(res.status, 401, 'Unauthenticated announcement toggle must return 401');

  res = await client1.request('/api?action=admin_announcement_delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'ann_missing' }),
  });
  assert.equal(res.status, 401, 'Unauthenticated announcement delete must return 401');

  // Admin publishes 2 announcements: one regular with malicious javascript: URL (must strip to ''), one pinned with safe link
  res = await client1.request('/api?action=admin_announcement_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({
      title: 'Lịch Hỗ Trợ Cuối Tuần',
      content: 'Studio làm việc 8:00 - 22:00 tất cả các ngày.',
      type: 'info',
      ctaLabel: 'Thử XSS',
      ctaUrl: 'javascript:alert(1)',
      pinned: false,
      active: true,
    }),
  });
  assert.equal(res.status, 200);
  const ann1 = (await res.json()).announcement;
  assert.ok(ann1.id.startsWith('ann_'));
  assert.equal(ann1.ctaUrl, '', 'javascript: CTA URL must be stripped cleanly');

  res = await client1.request('/api?action=admin_announcement_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({
      title: 'Ưu Đãi Mùa Cưới Giảm 20%',
      content: 'Tặng gói nhạc cưới riêng khi đặt thiệp trong tháng này.',
      type: 'promo',
      ctaLabel: 'Xem Bảng Giá',
      ctaUrl: '#bang-gia',
      pinned: true,
      active: true,
    }),
  });
  assert.equal(res.status, 200);
  const ann2 = (await res.json()).announcement;
  assert.equal(ann2.pinned, true);
  assert.equal(ann2.ctaUrl, '#bang-gia');

  // Public announcements & public_store must return pinned first
  res = await client1.request('/api?action=announcements');
  assert.equal(res.status, 200);
  const pubAnnsBeforeRestart = (await res.json()).announcements;
  assert.equal(pubAnnsBeforeRestart.length, 2);
  assert.equal(pubAnnsBeforeRestart[0].id, ann2.id, 'Pinned announcement must appear first');

  res = await client1.request('/api?action=public_store');
  assert.equal(res.status, 200);
  const psAnnsBeforeRestart = (await res.json()).announcements;
  assert.equal(psAnnsBeforeRestart.length, 2);
  assert.equal(psAnnsBeforeRestart[0].id, ann2.id);

  // Admin edits ann1 -> preserves createdAt and updates title + safe https CTA URL
  const origCreatedAt = ann1.createdAt;
  res = await client1.request('/api?action=admin_announcement_save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({
      id: ann1.id,
      title: 'Lịch Hỗ Trợ Cuối Tuần (Đã Cập Nhật)',
      content: 'Tư vấn 1-1 qua Zalo 0354 248 177.',
      type: 'event',
      ctaLabel: 'Nhắn Zalo',
      ctaUrl: 'https://zalo.me/0354248177',
      pinned: false,
      active: true,
    }),
  });
  assert.equal(res.status, 200);
  const ann1Edited = (await res.json()).announcement;
  assert.equal(ann1Edited.id, ann1.id);
  assert.equal(ann1Edited.createdAt, origCreatedAt);
  assert.equal(ann1Edited.ctaUrl, 'https://zalo.me/0354248177');
  ok('Admin announcements enforce auth, strip XSS URLs, prioritize pinned items & preserve createdAt on edit');

  // 1.8 RESTART SERVER and verify 100% persistence across cold reboot!
  await app1.close();
  app1 = null;

  app2 = await createRenderServer({ dataDir: tmpDataDir, isRender: true });
  const client2 = await createHttpInvoker(app2);

  // Payment status still paid after restart
  res = await client2.request(`/api?action=payment_status&code=${payCode}`);
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.status, 'paid');
  assert.equal(json.invitation.order.bankRef, 'FT2611260001');

  // Admin DB still sees booking & both chat threads with waiting customer on top
  res = await client2.request('/api?action=admin_db', { headers: { 'X-Auth-Token': adminToken } });
  assert.equal(res.status, 200);
  json = await res.json();
  assert.equal(json.db.bookings.length, 1);
  assert.equal(json.db.chatThreads.length, 2);
  assert.equal(json.db.chatThreads[0].id, 'th_vercel_2');

  // Uploaded PNG media bytes + CORP + nosniff + HEAD support survive restart byte-for-byte!
  res = await client2.request(uploadJson.url, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await res.arrayBuffer()).byteLength, 0);

  res = await client2.request(uploadJson.url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const gotBytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual(gotBytes, fakePng);

  // Disk store plain text get() fallback to .bin matches Postgres store contract
  await app2.runtime.stores.dataStore.set('plain_bin_key', 'hello-bin');
  assert.equal(await app2.runtime.stores.dataStore.get('plain_bin_key'), 'hello-bin');

  // Persistent Announcements survive server restart + toggle hide/show + permanent delete!
  res = await client2.request('/api?action=announcements');
  assert.equal(res.status, 200);
  const pubAnnsAfterRestart = (await res.json()).announcements;
  assert.equal(pubAnnsAfterRestart.length, 2, 'Announcements must persist across server restarts');
  assert.equal(pubAnnsAfterRestart[0].id, ann2.id);
  assert.equal(pubAnnsAfterRestart[1].title, 'Lịch Hỗ Trợ Cuối Tuần (Đã Cập Nhật)');

  // Toggle ann2 active=false -> hidden from public, visible to admin ?all=1
  res = await client2.request('/api?action=admin_announcement_toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({ id: ann2.id, field: 'active' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).announcement.active, false);

  res = await client2.request('/api?action=announcements');
  assert.equal((await res.json()).announcements.length, 1, 'Hidden announcement must not appear to public');
  res = await client2.request('/api?action=announcements&all=1', { headers: { 'X-Auth-Token': adminToken } });
  assert.equal((await res.json()).announcements.length, 2, 'Admin ?all=1 must see both active and hidden announcements');
  // Non-admin ?all=1 must still only see active announcements
  res = await client2.request('/api?action=announcements&all=1');
  assert.equal((await res.json()).announcements.length, 1, 'Public ?all=1 must never expose hidden announcements');

  // Permanent delete ann1 and ann2 (second delete returns 404)
  res = await client2.request('/api?action=admin_announcement_delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({ id: ann1.id }),
  });
  assert.equal(res.status, 200);
  res = await client2.request('/api?action=admin_announcement_delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({ id: ann1.id }),
  });
  assert.equal(res.status, 404);
  res = await client2.request('/api?action=admin_announcement_delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
    body: JSON.stringify({ id: ann2.id }),
  });
  assert.equal(res.status, 200);
  res = await client2.request('/api?action=announcements&all=1', { headers: { 'X-Auth-Token': adminToken } });
  assert.equal((await res.json()).announcements.length, 0);

  ok('Full data persistence across Render server restart (payments, sessions, bookings, chats, announcements, binary media + HEAD)');

  // =========================================================================
  // SUITE 1B: Mandatory OTP Registration (Phone & Gmail), Live Resend OTP Login,
  //           & Facebook / Google Login + Account Linking + Safe Unlink
  // =========================================================================
  // 1B.1 Register WITHOUT OTP MUST be rejected (both phone & gmail)
  res = await client2.request('/api?action=auth_register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'phone', name: 'No Otp', phone: '0981234567', password: 'Password123' }),
  });
  assert.equal(res.status, 400);
  res = await client2.request('/api?action=auth_register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'gmail', name: 'No Otp', email: 'nootp@gmail.com', confirmEmail: 'nootp@gmail.com', password: 'Password123' }),
  });
  assert.equal(res.status, 400);

  // Invalid phone / fake repeated phone / non-gmail rejected
  for (const badReq of [
    { channel: 'phone', target: '091234567', purpose: 'register' },
    { channel: 'phone', target: '0988888888', purpose: 'register' },
    { channel: 'gmail', target: 'baduser@yahoo.com', purpose: 'register' },
  ]) {
    res = await client2.request('/api?action=auth_otp_send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(badReq),
    });
    assert.equal(res.status, 400);
  }

  // Phone OTP send -> 30s cooldown -> wrong code -> right code -> register -> replay blocked -> duplicate blocked
  res = await client2.request('/api?action=auth_otp_send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'phone', target: '0981234567', purpose: 'register' }),
  });
  assert.equal(res.status, 200);
  const phoneOtpSend = await res.json();
  assert.equal(phoneOtpSend.delivery, 'on_screen_fallback');
  assert.match(phoneOtpSend.previewCode, /^\d{6}$/);

  // Immediate resend hits 429 cooldown
  res = await client2.request('/api?action=auth_otp_send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'phone', target: '0981234567', purpose: 'register' }),
  });
  assert.equal(res.status, 429);

  // Wrong code decrements remainingAttempts
  const wrongPhoneCode = phoneOtpSend.previewCode === '000000' ? '111111' : '000000';
  res = await client2.request('/api?action=auth_otp_verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'phone', target: '0981234567', code: wrongPhoneCode, purpose: 'register' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).remainingAttempts, 4);

  // Right code issues verificationToken
  res = await client2.request('/api?action=auth_otp_verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'phone', target: '0981234567', code: phoneOtpSend.previewCode, purpose: 'register' }),
  });
  assert.equal(res.status, 200);
  const phoneOtpVer = await res.json();
  assert.equal(phoneOtpVer.verified, true);
  assert.ok(phoneOtpVer.verificationToken.startsWith('otpv_'));

  // Complete Phone registration
  res = await client2.request('/api?action=auth_register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'phone',
      name: 'Phạm Quốc Bảo',
      phone: '0981234567',
      password: 'UserPass#123',
      otpVerificationToken: phoneOtpVer.verificationToken,
    }),
  });
  assert.equal(res.status, 200);
  const phoneUserReg = await res.json();
  assert.equal(phoneUserReg.user.phone, '0981234567');
  assert.equal(phoneUserReg.user.phoneVerified, true);
  assert.equal(phoneUserReg.user.hasPassword, true);
  const phoneUserToken = phoneUserReg.token;

  // Replay of consumed OTP token MUST fail
  res = await client2.request('/api?action=auth_register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'phone',
      name: 'Replay User',
      phone: '0981234567',
      password: 'UserPass#123',
      otpVerificationToken: phoneOtpVer.verificationToken,
    }),
  });
  assert.equal(res.status, 400);

  // Duplicate phone register OTP MUST return 409
  res = await client2.request('/api?action=auth_otp_send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'phone', target: '0981234567', purpose: 'register' }),
  });
  assert.equal(res.status, 409);

  // Security check: purpose='login' WITHOUT live gateway MUST fail (NEVER emit previewCode!)
  res = await client2.request('/api?action=auth_otp_send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'phone', target: '0981234567', purpose: 'login' }),
  });
  assert.equal(res.status, 400);
  const blockedLoginOtp = await res.json();
  assert.equal(blockedLoginOtp.previewCode, undefined, 'Login OTP must NEVER leak previewCode');

  // Lockout check: 5 wrong OTP attempts delete OTP record
  res = await client2.request('/api?action=auth_otp_send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'gmail', target: 'lockouttest@gmail.com', purpose: 'register' }),
  });
  assert.equal(res.status, 200);
  const lockOtp = await res.json();
  const lockWrong = lockOtp.previewCode === '999999' ? '888888' : '999999';
  for (let i = 1; i <= 5; i++) {
    res = await client2.request('/api?action=auth_otp_verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'gmail', target: 'lockouttest@gmail.com', code: lockWrong, purpose: 'register' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).remainingAttempts, 5 - i);
  }
  // Even submitting the original right code after lockout MUST fail because record was deleted
  res = await client2.request('/api?action=auth_otp_verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'gmail', target: 'lockouttest@gmail.com', code: lockOtp.previewCode, purpose: 'register' }),
  });
  assert.equal(res.status, 400);
  ok('Mandatory Phone/Gmail OTP registration, cooldown, replay rejection, no-leak login guard & 5-attempt lockout verified');

  // 1B.2 Live Resend Email OTP Gateway (zero previewCode leak!) + Passwordless OTP Login + Admin OTP Block
  const origFetch = globalThis.fetch;
  let lastSentEmailHtml = '';
  let liveGmailUserToken = '';
  try {
    process.env.RESEND_API_KEY = 're_live_mock_key_123';
    globalThis.fetch = async (url, init = {}) => {
      const s = String(url);
      if (s === 'https://api.resend.com/emails') {
        const bodyObj = JSON.parse(String(init.body || '{}'));
        lastSentEmailHtml = String(bodyObj.html || '');
        return new Response(JSON.stringify({ id: 'em_mock_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      // Facebook OAuth + Graph mocks
      if (s.startsWith('https://graph.facebook.com/v21.0/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'fb_live_token_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://graph.facebook.com/app?')) {
        if (s.includes('bad_app_tok')) {
          return new Response(JSON.stringify({ id: '999999999999' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ id: process.env.FACEBOOK_APP_ID }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://graph.facebook.com/me?')) {
        if (s.includes('fb_admin_tok')) {
          return new Response(JSON.stringify({ id: 'fb_adm_1', name: 'Admin FB', email: 'lochoipes@gmail.com' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (s.includes('fb_second_tok')) {
          return new Response(JSON.stringify({ id: 'fb_uid_second', name: 'Second FB', email: 'secondfb@gmail.com' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          id: 'fb_uid_bao_1',
          name: 'Quốc Bảo FB',
          email: 'livegmail@gmail.com', // intentionally matches another user's email to test ID-first lookup!
          picture: { data: { url: 'https://cdn.example.com/fb.jpg' } },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      // Google OAuth + GIS mocks
      if (s === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'g_oauth_tok_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://www.googleapis.com/oauth2/v3/userinfo')) {
        return new Response(JSON.stringify({
          sub: 'g_sub_bao_1',
          name: 'Quốc Bảo Google',
          email: 'baogoogle@gmail.com',
          email_verified: true,
          picture: 'https://cdn.example.com/g.jpg',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://oauth2.googleapis.com/tokeninfo?id_token=')) {
        if (s.includes('wrong_aud_id')) {
          return new Response(JSON.stringify({ sub: 'g_sub_x', email: 'x@gmail.com', email_verified: 'true', aud: 'other-client-id' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (s.includes('admin_g_id')) {
          return new Response(JSON.stringify({ sub: 'g_sub_adm', email: 'lochoipes@gmail.com', email_verified: 'true', aud: process.env.GOOGLE_CLIENT_ID }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (s.includes('social_only_g_id')) {
          return new Response(JSON.stringify({ sub: 'g_sub_only_1', name: 'Google Only', email: 'googleonly@gmail.com', email_verified: 'true', aud: process.env.GOOGLE_CLIENT_ID }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          sub: 'g_sub_bao_1',
          name: 'Quốc Bảo Google',
          email: 'baogoogle@gmail.com',
          email_verified: 'true',
          aud: process.env.GOOGLE_CLIENT_ID,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return await origFetch(url, init);
    };

    // Send live Resend Email OTP -> MUST omit previewCode
    res = await client2.request('/api?action=auth_otp_send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'gmail', target: 'livegmail@gmail.com', purpose: 'register' }),
    });
    assert.equal(res.status, 200);
    const liveSend = await res.json();
    assert.equal(liveSend.delivery, 'email');
    assert.equal(liveSend.provider, 'resend');
    assert.equal(liveSend.previewCode, undefined, 'Live Email OTP must NEVER leak previewCode');
    const extractedRegOtp = lastSentEmailHtml.match(/>(\d{6})</)?.[1] || '';
    assert.match(extractedRegOtp, /^\d{6}$/, 'Resend email HTML must contain 6-digit OTP code');

    res = await client2.request('/api?action=auth_register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'gmail',
        name: 'Khách Gmail Live',
        email: 'livegmail@gmail.com',
        confirmEmail: 'livegmail@gmail.com',
        password: 'GmailPass#123',
        otpCode: extractedRegOtp,
      }),
    });
    assert.equal(res.status, 200);
    const liveReg = await res.json();
    assert.equal(liveReg.user.emailVerified, true);
    assert.equal(liveReg.user.otpVerifiedDelivery, 'email');
    liveGmailUserToken = liveReg.token;

    // Master Admin MUST be blocked from OTP login with 403
    res = await client2.request('/api?action=auth_otp_send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'gmail', target: 'lochoipes@gmail.com', purpose: 'login' }),
    });
    assert.equal(res.status, 403);

    // Non-admin live OTP login flow works cleanly
    res = await client2.request('/api?action=auth_otp_send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'gmail', target: 'livegmail@gmail.com', purpose: 'login' }),
    });
    assert.equal(res.status, 200);
    const liveLoginSend = await res.json();
    assert.equal(liveLoginSend.delivery, 'email');
    assert.equal(liveLoginSend.previewCode, undefined);
    const extractedLoginOtp = lastSentEmailHtml.match(/>(\d{6})</)?.[1] || '';
    assert.match(extractedLoginOtp, /^\d{6}$/);

    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'otp', channel: 'gmail', identifier: 'livegmail@gmail.com', otpCode: extractedLoginOtp }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.email, 'livegmail@gmail.com');
    ok('Live Resend Email OTP (zero previewCode leak), OTP login & Master Admin OTP block verified');

    // 1B.3 Authenticated OAuth Account Linking (Facebook & Google), ID-First Login, Conflict 409 & Safe Unlink
    res = await client2.request('/api?action=oauth_link_init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'facebook', returnTo: 'https://lamour-thiep-cuoi.vercel.app/' }),
    });
    assert.equal(res.status, 401, 'Unauthenticated oauth_link_init must return 401');

    // Init Facebook link for phone user (X-Auth-Token never in redirectUrl!)
    res = await client2.request('/api?action=oauth_link_init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': phoneUserToken },
      body: JSON.stringify({ provider: 'facebook', returnTo: 'https://lamour-thiep-cuoi.vercel.app/' }),
    });
    assert.equal(res.status, 200);
    const fbLinkInit = await res.json();
    assert.ok(fbLinkInit.redirectUrl.startsWith('https://www.facebook.com/v21.0/dialog/oauth?'));
    assert.equal(fbLinkInit.redirectUrl.includes(phoneUserToken), false, 'OAuth redirectUrl must NEVER contain authToken');
    const fbLinkState = new URL(fbLinkInit.redirectUrl).searchParams.get('state');

    res = await client2.request(`/api?action=oauth_facebook_callback&code=fb_code_1&state=${fbLinkState}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const fbLinkedLoc = res.headers.get('location');
    assert.ok(fbLinkedLoc.includes('role=account') && fbLinkedLoc.includes('oauth_linked=facebook'));

    // Init Google link for the same phone user
    res = await client2.request('/api?action=oauth_link_init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': phoneUserToken },
      body: JSON.stringify({ provider: 'google', returnTo: 'https://lamour-thiep-cuoi.vercel.app/' }),
    });
    assert.equal(res.status, 200);
    const gLinkInit = await res.json();
    const gLinkState = new URL(gLinkInit.redirectUrl).searchParams.get('state');
    res = await client2.request(`/api?action=oauth_google_callback&code=g_code_1&state=${gLinkState}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const gLinkedLoc = res.headers.get('location');
    assert.ok(gLinkedLoc.includes('role=account') && gLinkedLoc.includes('oauth_linked=google'));

    // auth_me confirms both Facebook and Google linked to phone user
    res = await client2.request('/api?action=auth_me', { headers: { 'X-Auth-Token': phoneUserToken } });
    assert.equal(res.status, 200);
    const linkedProfile = (await res.json()).user;
    assert.equal(linkedProfile.facebookId, 'fb_uid_bao_1');
    assert.equal(linkedProfile.googleId, 'g_sub_bao_1');
    assert.equal(linkedProfile.googleEmail, 'baogoogle@gmail.com');

    // Logging in via Facebook token whose fbEmail matches another user's email MUST still resolve to phone user (ID-first lookup!)
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'facebook_token', accessToken: 'fb_valid_tok' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.id, phoneUserReg.user.id, 'Facebook login must prioritize linked facebookId over email match');

    // Wrong FB App ID / Wrong Google aud -> 401; Admin email via FB or Google -> 403
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'facebook_token', accessToken: 'bad_app_tok' }),
    });
    assert.equal(res.status, 401);
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google_token', idToken: 'wrong_aud_id' }),
    });
    assert.equal(res.status, 401);
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'facebook_token', accessToken: 'fb_admin_tok' }),
    });
    assert.equal(res.status, 403);
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google_token', idToken: 'admin_g_id' }),
    });
    assert.equal(res.status, 403);

    // Conflict protection: another user trying to link already-linked Facebook/Google -> 409
    res = await client2.request('/api?action=auth_link_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': liveGmailUserToken },
      body: JSON.stringify({ provider: 'facebook', accessToken: 'fb_valid_tok' }),
    });
    assert.equal(res.status, 409);
    res = await client2.request('/api?action=auth_link_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': liveGmailUserToken },
      body: JSON.stringify({ provider: 'google', idToken: 'valid_bao_id' }),
    });
    assert.equal(res.status, 409);

    // Phone+Password user can safely unlink Facebook
    res = await client2.request('/api?action=auth_unlink_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': phoneUserToken },
      body: JSON.stringify({ provider: 'facebook' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.facebookId, undefined);

    // Anti-lockout: Google-only user (hasPassword: false) CANNOT unlink Google until another provider is linked
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google_token', idToken: 'social_only_g_id' }),
    });
    assert.equal(res.status, 200);
    const gOnlyLogin = await res.json();
    assert.equal(gOnlyLogin.user.hasPassword, false);

    res = await client2.request('/api?action=auth_unlink_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': gOnlyLogin.token },
      body: JSON.stringify({ provider: 'google' }),
    });
    assert.equal(res.status, 400, 'Google-only user must NOT be allowed to unlink their sole login method');

    // Simulate legacy v14 Google-only user (hasPassword undefined, provider === 'google') -> ALSO protected!
    const authForLegacy = await app2.runtime.stores.dataStore.get('auth', { type: 'json' });
    const gOnlyRec = authForLegacy.users.find(u => u.id === gOnlyLogin.user.id);
    delete gOnlyRec.hasPassword;
    await app2.runtime.stores.dataStore.setJSON('auth', authForLegacy);
    res = await client2.request('/api?action=auth_unlink_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': gOnlyLogin.token },
      body: JSON.stringify({ provider: 'google' }),
    });
    assert.equal(res.status, 400, 'Legacy v14 Google-only user must ALSO be protected from unlink lockout');

    // Link Facebook to Google-only user -> now unlinking Google succeeds safely!
    res = await client2.request('/api?action=auth_link_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': gOnlyLogin.token },
      body: JSON.stringify({ provider: 'facebook', accessToken: 'fb_second_tok' }),
    });
    assert.equal(res.status, 200);
    res = await client2.request('/api?action=auth_unlink_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': gOnlyLogin.token },
      body: JSON.stringify({ provider: 'google' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.googleId, undefined);

    // Backwards compatibility: SePay webhook still matches legacy LAMOUR... payment codes!
    const legacyCode = 'LAMOUR998877';
    await app2.runtime.stores.paymentStore.setJSON(`pay/${legacyCode}`, {
      code: legacyCode,
      invitationId: invId,
      clientToken,
      name: 'Legacy Order',
      phone: '0987654321',
      packageId: 'pkg_basic',
      packageName: 'Gói Cơ Bản',
      amount: 99000,
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 900000).toISOString(),
    });
    res = await client2.request('/api?action=payment_webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Apikey ${process.env.SEPAY_API_KEY}` },
      body: JSON.stringify({ gateway: 'MBBank', transferType: 'in', transferAmount: 99000, content: `CK ${legacyCode}`, referenceCode: 'FT_LEGACY_1' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).matched[0].code, legacyCode);

    ok('Facebook & Google OAuth/token linking, ID-first login, 409 conflict guard, anti-lockout unlink & legacy LAMOUR webhook compatibility verified');

    // 1B.4 OAuth & OTP Security Hardening:
    // - Confused-deputy defense when FACEBOOK_APP_ID / GOOGLE_CLIENT_ID is unset -> 400!
    // - Social hijack defense: different facebookId/googleId with existing user's email -> 409 (never overwrite!)
    // - Admin blocked from oauth_link_init & auth_link_social (403); customer blocked from linking ADMIN_EMAIL (403)
    // - Google email_verified:'false' string & empty sub rejected (401)
    // - Empty identifier OTP login rejected (400, never matches phone-less social user)
    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'otp', channel: 'phone', identifier: '', otpCode: '123456' }),
    });
    assert.equal(res.status, 400, 'Empty phone OTP login must fail 400 instead of matching social users');

    res = await client2.request('/api?action=oauth_link_init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
      body: JSON.stringify({ provider: 'google', returnTo: 'https://lamour-thiep-cuoi.vercel.app/' }),
    });
    assert.equal(res.status, 403, 'Admin account must be blocked from oauth_link_init');

    res = await client2.request('/api?action=auth_link_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': adminToken },
      body: JSON.stringify({ provider: 'facebook', accessToken: 'fb_valid_tok' }),
    });
    assert.equal(res.status, 403, 'Admin account must be blocked from auth_link_social');

    res = await client2.request('/api?action=auth_link_social', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': phoneUserToken },
      body: JSON.stringify({ provider: 'facebook', accessToken: 'fb_admin_tok' }),
    });
    assert.equal(res.status, 403, 'Customer must be blocked from linking Facebook with ADMIN_EMAIL');

    // Hijack defense: phone user currently has googleId='g_sub_bao_1', email='baogoogle@gmail.com'.
    // A DIFFERENT Google sub claiming email='baogoogle@gmail.com' MUST return 409 and NOT overwrite googleId!
    const prevMockFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const s = String(url);
      if (s.startsWith('https://oauth2.googleapis.com/tokeninfo?id_token=hijack_g_id')) {
        return new Response(JSON.stringify({ sub: 'g_sub_attacker_999', name: 'Attacker', email: 'baogoogle@gmail.com', email_verified: 'true', aud: process.env.GOOGLE_CLIENT_ID }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://oauth2.googleapis.com/tokeninfo?access_token=str_false_tok')) {
        return new Response(JSON.stringify({ aud: process.env.GOOGLE_CLIENT_ID }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://www.googleapis.com/oauth2/v3/userinfo') && String(init?.headers?.authorization || '').includes('str_false_tok')) {
        return new Response(JSON.stringify({ sub: 'g_sub_unver', email: 'unver@gmail.com', email_verified: 'false' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://oauth2.googleapis.com/tokeninfo?access_token=empty_sub_tok')) {
        return new Response(JSON.stringify({ aud: process.env.GOOGLE_CLIENT_ID }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://www.googleapis.com/oauth2/v3/userinfo') && String(init?.headers?.authorization || '').includes('empty_sub_tok')) {
        return new Response(JSON.stringify({ sub: '', email: 'nosub@gmail.com', email_verified: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return await prevMockFetch(url, init);
    };

    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google_token', idToken: 'hijack_g_id' }),
    });
    assert.equal(res.status, 409, 'Different Google sub matching already-linked user email MUST return 409');
    res = await client2.request('/api?action=auth_me', { headers: { 'X-Auth-Token': phoneUserToken } });
    assert.equal((await res.json()).user.googleId, 'g_sub_bao_1', 'Original user googleId must NOT be overwritten');

    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google_token', accessToken: 'str_false_tok' }),
    });
    assert.equal(res.status, 401, 'Google email_verified="false" string must be strictly rejected');

    res = await client2.request('/api?action=auth_login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'google_token', accessToken: 'empty_sub_tok' }),
    });
    assert.equal(res.status, 401, 'Google userinfo with empty sub must be strictly rejected');

    // Confused-deputy check: unsetting FACEBOOK_APP_ID / GOOGLE_CLIENT_ID MUST reject token login (400) instead of bypassing app/aud check!
    const savedFbId = process.env.FACEBOOK_APP_ID;
    const savedGId = process.env.GOOGLE_CLIENT_ID;
    delete process.env.FACEBOOK_APP_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    try {
      res = await client2.request('/api?action=auth_login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'facebook_token', accessToken: 'fb_valid_tok' }),
      });
      assert.equal(res.status, 400, 'facebook_token login must reject when FACEBOOK_APP_ID is unset');
      res = await client2.request('/api?action=auth_login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'google_token', idToken: 'valid_bao_id' }),
      });
      assert.equal(res.status, 400, 'google_token login must reject when GOOGLE_CLIENT_ID is unset');
    } finally {
      process.env.FACEBOOK_APP_ID = savedFbId;
      process.env.GOOGLE_CLIENT_ID = savedGId;
    }
    ok('OAuth & OTP security hardening (app/aud required, hijack 409, admin link block, string false & empty sub rejection) verified');

    // 1B.5 Multi-Provider Email & SMS OTP Gateways (Brevo, eSMS, Twilio, Custom Webhooks, 502 error/network & STRICT_OTP_GATEWAY)
    delete process.env.RESEND_API_KEY;
    let lastProviderCall = null;
    globalThis.fetch = async (url, init = {}) => {
      const s = String(url);
      lastProviderCall = { url: s, headers: init.headers || {}, body: init.body };
      if (s === 'https://api.brevo.com/v3/smtp/email') {
        if (process.env.BREVO_API_KEY === 'brevo_fail') return new Response('Bad Key', { status: 401 });
        return new Response(JSON.stringify({ messageId: 'brevo_1' }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (s.includes('rest.esms.vn')) {
        if (process.env.ESMS_API_KEY === 'esms_fail') return new Response(JSON.stringify({ CodeResult: '99', ErrorMessage: 'Balance' }), { status: 200, headers: { 'content-type': 'application/json' } });
        return new Response(JSON.stringify({ CodeResult: '100', SMSID: 'sms_1' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (s.includes('api.twilio.com')) {
        if (process.env.TWILIO_AUTH_TOKEN === 'tw_fail') return new Response('Unauthorized', { status: 401 });
        return new Response(JSON.stringify({ sid: 'SM123' }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (s.startsWith('https://hooks.otp.example/net-err')) {
        throw new Error('ECONNREFUSED');
      }
      if (s.startsWith('https://hooks.otp.example/fail')) {
        return new Response('Down', { status: 503 });
      }
      if (s.startsWith('https://hooks.otp.example/')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return await origFetch(url, init);
    };

    try {
      // Brevo 200 & 502
      process.env.BREVO_API_KEY = 'brevo_ok';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'gmail', target: 'brevotest@gmail.com', purpose: 'register' }),
      });
      assert.equal(res.status, 200);
      const brevoJson = await res.json();
      assert.equal(brevoJson.provider, 'brevo');
      assert.equal(brevoJson.previewCode, undefined);
      process.env.BREVO_API_KEY = 'brevo_fail';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'gmail', target: 'brevofail@gmail.com', purpose: 'register' }),
      });
      assert.equal(res.status, 502);
      delete process.env.BREVO_API_KEY;

      // eSMS CodeResult 100 -> 200, CodeResult 99 -> 502
      process.env.ESMS_API_KEY = 'esms_ok';
      process.env.ESMS_SECRET_KEY = 'esms_sec';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0911223344', purpose: 'register' }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).provider, 'esms');
      process.env.ESMS_API_KEY = 'esms_fail';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0911223345', purpose: 'register' }),
      });
      assert.equal(res.status, 502);
      delete process.env.ESMS_API_KEY;
      delete process.env.ESMS_SECRET_KEY;

      // Twilio +84 E.164 conversion -> 200 & 502
      process.env.TWILIO_ACCOUNT_SID = 'AC12345';
      process.env.TWILIO_AUTH_TOKEN = 'tw_ok';
      process.env.TWILIO_FROM_NUMBER = '+15550001111';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0922334455', purpose: 'register' }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).provider, 'twilio');
      assert.ok(String(lastProviderCall.body).includes('To=%2B84922334455'), 'Twilio must convert 0xxx to +84xxx E.164');
      process.env.TWILIO_AUTH_TOKEN = 'tw_fail';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0922334456', purpose: 'register' }),
      });
      assert.equal(res.status, 502);
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
      delete process.env.TWILIO_FROM_NUMBER;

      // Custom Email & SMS Webhooks (with x-webhook-secret + 502 HTTP fail + 502 network throw)
      process.env.OTP_WEBHOOK_SECRET = 'wh_secret_99';
      process.env.OTP_EMAIL_WEBHOOK_URL = 'https://hooks.otp.example/email';
      process.env.OTP_SMS_WEBHOOK_URL = 'https://hooks.otp.example/sms';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'gmail', target: 'whemail@gmail.com', purpose: 'register' }),
      });
      assert.equal(res.status, 200);
      assert.equal(lastProviderCall.headers['x-webhook-secret'], 'wh_secret_99');
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0933445566', purpose: 'register' }),
      });
      assert.equal(res.status, 200);
      assert.equal(lastProviderCall.headers['x-webhook-secret'], 'wh_secret_99');

      process.env.OTP_EMAIL_WEBHOOK_URL = 'https://hooks.otp.example/net-err';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'gmail', target: 'whneterr@gmail.com', purpose: 'register' }),
      });
      assert.equal(res.status, 502, 'Network rejection in OTP webhook must return clean 502 instead of 500');

      process.env.OTP_SMS_WEBHOOK_URL = 'https://hooks.otp.example/fail';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0933445567', purpose: 'register' }),
      });
      assert.equal(res.status, 502);
      delete process.env.OTP_EMAIL_WEBHOOK_URL;
      delete process.env.OTP_SMS_WEBHOOK_URL;
      delete process.env.OTP_WEBHOOK_SECRET;

      // STRICT_OTP_GATEWAY=true blocks on_screen_fallback for registration too (400)
      process.env.STRICT_OTP_GATEWAY = 'true';
      res = await client2.request('/api?action=auth_otp_send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'phone', target: '0944556677', purpose: 'register' }),
      });
      assert.equal(res.status, 400, 'STRICT_OTP_GATEWAY=true must disable on_screen_fallback');
      delete process.env.STRICT_OTP_GATEWAY;
    } finally {
      delete process.env.BREVO_API_KEY;
      delete process.env.ESMS_API_KEY;
      delete process.env.ESMS_SECRET_KEY;
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
      delete process.env.TWILIO_FROM_NUMBER;
      delete process.env.OTP_EMAIL_WEBHOOK_URL;
      delete process.env.OTP_SMS_WEBHOOK_URL;
      delete process.env.OTP_WEBHOOK_SECRET;
      delete process.env.STRICT_OTP_GATEWAY;
    }
    ok('All OTP gateways (Brevo, eSMS, Twilio +84, Email/SMS Webhooks, 502 network errors & STRICT_OTP_GATEWAY) verified');
  } finally {
    delete process.env.RESEND_API_KEY;
    globalThis.fetch = origFetch;
  }

  // 1.9 Ephemeral warning when running on Render Free without DATABASE_URL or DATA_DIR
  const ephemDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lamour-ephem-'));
  const prevCwd = process.cwd();
  try {
    appEphemeral = await createRenderServer({ databaseUrl: '', dataDir: '', isRender: true });
    assert.equal(appEphemeral.runtime.engine, 'render-ephemeral-v14');
    assert.equal(appEphemeral.runtime.persistent, false);
    assert.ok(appEphemeral.runtime.storageWarning.includes('DATABASE_URL'));
    ok('Render Free without DATABASE_URL/DATA_DIR explicitly flags persistent=false + storageWarning');
  } finally {
    if (appEphemeral) {
      await appEphemeral.close();
      appEphemeral = null;
    }
    await fs.rm(ephemDir, { recursive: true, force: true }).catch(() => {});
    process.chdir(prevCwd);
  }

  // =========================================================================
  // SUITE 2: PostgreSQL Store Adapter (Neon TLS, idle-error crash safety, cold-wake retry & SQL)
  // =========================================================================
  // 2.1 Verify SSL & connection config across Neon, Supabase pooler, Render Postgres & localhost
  const neonCfg = buildPgPoolConfig('postgresql://u:p@ep-abc.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require');
  assert.deepEqual(neonCfg.ssl, { rejectUnauthorized: true });
  assert.equal(neonCfg.keepAlive, true);
  assert.ok(neonCfg.connectionTimeoutMillis >= 20000);

  const supaCfg = buildPgPoolConfig('postgresql://u:p@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?sslmode=require');
  assert.deepEqual(supaCfg.ssl, { rejectUnauthorized: false });
  assert.equal(supaCfg.connectionString.includes('sslmode='), false, 'Supabase/Render URL must strip conflicting sslmode');

  const localCfg = buildPgPoolConfig('postgresql://postgres:pass@localhost:5432/lamour');
  assert.equal(localCfg.ssl, false);

  // 2.2 Verify cold-wake retry + pool.on('error') prevents Node crash on Neon auto-suspend!
  const mockPool = makeInMemoryPgPool({ failInitialQueries: 1 });
  const pgRuntime = await createPostgresStores(
    'postgresql://demo:pass@ep-demo.ap-southeast-1.aws.neon.tech/neondb?sslmode=require',
    { pool: mockPool, initRetryDelayMs: 5 }
  );
  assert.ok(mockPool.listenerCount('error') >= 1, 'pg.Pool MUST attach an error listener to survive Neon auto-suspend');
  // Emit an idle client disconnect error — must NOT throw uncaught exception!
  mockPool.emit('error', new Error('57P01 terminating connection due to administrator command'));
  assert.ok(mockPool.sqlLog.some(q => q.sql.includes('CREATE TABLE IF NOT EXISTS lamour_kv_store')));

  await pgRuntime.stores.dataStore.setJSON('core', { version: 14, ok: true });
  const gotCore = await pgRuntime.stores.dataStore.get('core', { type: 'json' });
  assert.deepEqual(gotCore, { version: 14, ok: true });

  await pgRuntime.stores.chatStore.setJSON('chat/th_100%_a', { id: 'th_100%_a' });
  await pgRuntime.stores.chatStore.setJSON('chat/th_100X_b', { id: 'th_100X_b' });
  const listedEscaped = await pgRuntime.stores.chatStore.list({ prefix: 'chat/th_100%' });
  assert.equal(listedEscaped.blobs.length, 1);
  assert.equal(listedEscaped.blobs[0].key, 'chat/th_100%_a');

  await pgRuntime.stores.mediaStore.set('med_pg1', fakePng, { metadata: { mime: 'image/png' } });
  const pgMedia = await pgRuntime.stores.mediaStore.getWithMetadata('med_pg1', { type: 'arrayBuffer' });
  assert.equal(pgMedia.metadata.mime, 'image/png');
  assert.deepEqual(Buffer.from(pgMedia.data), fakePng);

  await pgRuntime.stores.chatStore.delete('chat/th_100%_a');
  assert.equal(await pgRuntime.stores.chatStore.get('chat/th_100%_a', { type: 'json' }), null);
  await pgRuntime.close();
  ok('PostgreSQL adapter passes Neon/Supabase SSL config, idle-error crash safety, cold-wake retry, JSONB, BYTEA & LIKE escape');

  // =========================================================================
  // SUITE 4: Security & Source Hygiene (Zero Emojis + Zero Plaintext Admin Password + Zero Leaked Live Secrets)
  // =========================================================================
  const checkPaths = [
    path.join(projectRoot, 'render.yaml'),
    path.join(projectRoot, '.env.example'),
    path.join(projectRoot, 'server', 'index.mjs'),
    path.join(projectRoot, 'server', 'api-core.mjs'),
    path.join(projectRoot, 'server', 'stores.mjs'),
  ];
  for (const dirName of ['test']) {
    const files = await fs.readdir(path.join(projectRoot, dirName));
    for (const f of files) checkPaths.push(path.join(projectRoot, dirName, f));
  }
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;
  const liveSepaySecretRe = /lamour_sp_[a-f0-9]{20,}/i;
  for (const fp of checkPaths) {
    const content = await fs.readFile(fp, 'utf8');
    const ext = path.extname(fp).toLowerCase();
    if (ext !== '.md') {
      assert.equal(emojiRe.test(content), false, `Emoji detected in ${fp}`);
    }
    assert.equal(liveSepaySecretRe.test(content), false, `Leaked live SEPAY_API_KEY detected in ${fp}`);
    if (ext === '.js' || ext === '.mjs') {
      // Hash-check every alphanumeric token in JS/MJS files (including test/) so zero plaintext password can ever slip in
      const tokens = new Set(content.match(/[A-Za-z0-9_@#!-]{6,32}/g) || []);
      for (const tok of tokens) {
        const digest = crypto.createHash('sha256').update(`lamour_v6:${tok}`).digest('hex');
        assert.notEqual(digest, MASTER_ADMIN_PASS_SHA256, `Plaintext master admin password leaked in ${fp}`);
      }
    }
  }
  ok('Strictly 0 emojis, 0 plaintext master admin passwords (incl. tests) & 0 leaked SEPAY secrets across all files');

  console.log(`\nRENDER + VERCEL BACKEND AUDIT SUMMARY: Passed ${passed} / ${passed} | Failed: 0`);
} finally {
  if (app1) await app1.close().catch(() => {});
  if (app2) await app2.close().catch(() => {});
  if (appEphemeral) await appEphemeral.close().catch(() => {});
  await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
  // Clean default render-store created by ephemeral test if present
  await fs.rm(path.join(projectRoot, 'data', 'render-store'), { recursive: true, force: true }).catch(() => {});
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
