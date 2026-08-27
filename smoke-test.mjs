import { JSDOM } from 'jsdom';
import fs from 'fs';
import { onRequest } from './functions/api/[[path]].js';

class MockKV {
  constructor(){ this.store = new Map(); }
  async get(k){ return this.store.has(k) ? this.store.get(k) : null; }
  async put(k,v){ this.store.set(k,v); }
  async list({prefix}={}){
    const keys = [...this.store.keys()].filter(k => !prefix || k.startsWith(prefix)).map(name => ({name}));
    return { keys };
  }
}
const env = { TD_KV: new MockKV(), SESSION_SECRET: 'smoke-test-secret', TEACHER_ADMIN_USER: 'Palpatine', TEACHER_ADMIN_PASS: 'Order-66' };

let failures = 0;
function assert(cond, msg){ if(!cond){ console.error('FAIL:', msg); failures++; } else { console.log('ok:', msg); } }
function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }

async function makeDom(){
  const html = fs.readFileSync('./index.html', 'utf-8');
  const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', url: 'https://time-detectives.pages.dev/' });
  const { window } = dom;

  // Mock fetch: route /api/* through the real Pages Function handler against our MockKV.
  window.fetch = async (url, opts = {}) => {
    const u = typeof url === 'string' ? url : url.toString();
    const fullUrl = u.startsWith('http') ? u : 'https://time-detectives.pages.dev' + u;
    const request = new Request(fullUrl, opts); // Node's global fetch classes — jsdom doesn't implement its own
    const res = await onRequest({ request, env });
    const body = await res.text();
    return new Response(body, { status: res.status, headers: { 'content-type': res.headers.get('content-type') || 'application/json' } });
  };

  // Storage isn't implemented by jsdom for file:// but https:// origin works; still, stub in-memory just in case.
  await sleep(50); // let the inline <script> tags execute
  return window;
}

const run = async () => {
  const window = await makeDom();
  const doc = window.document;

  // ---- Initial screen ----
  assert(doc.getElementById('screen-launch').classList.contains('active'), 'launch screen active on load');

  // ---- Sign up a new pupil ----
  doc.getElementById('btn-goto-signup').click();
  doc.getElementById('signup-name').value = 'Ada Lovelace';
  doc.getElementById('signup-email').value = 'ada@school.edu';
  doc.getElementById('signup-password').value = 'letmein1';
  doc.getElementById('form-signup').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(150);
  assert(doc.getElementById('screen-menu').classList.contains('active'), 'signup logs pupil straight into menu');
  assert(doc.getElementById('signup-error').textContent === '', 'no signup error shown');

  // ---- Award some points directly via the exposed game function, then confirm persist() synced to KV ----
  window.eval(`awardCaseCompletion(getCase(1), 'ideal');`);
  await sleep(1200); // allow debounced background sync (700ms) to fire

  const savedRaw = await env.TD_KV.get('player:ada@school.edu');
  assert(!!savedRaw, 'player record exists in KV after signup');
  const saved = JSON.parse(savedRaw);
  assert(saved.points > 0, `points synced to KV backend (points=${saved.points})`);

  // ---- Log out, then simulate a DIFFERENT device/browser signing back in ----
  doc.getElementById('btn-logout').click();
  await sleep(20);
  assert(doc.getElementById('screen-launch').classList.contains('active'), 'logout returns to launch screen');

  const window2 = await makeDom(); // fresh "browser" — no localStorage/sessionStorage carried over
  const doc2 = window2.document;
  doc2.getElementById('btn-goto-login').click();
  doc2.getElementById('tab-login').click();
  doc2.getElementById('login-id').value = 'Ada Lovelace';
  doc2.getElementById('login-password').value = 'letmein1';
  doc2.getElementById('form-login').dispatchEvent(new window2.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(200);
  assert(doc2.getElementById('screen-menu').classList.contains('active'), 'login on a fresh "device" reaches the menu');
  const pointsShown = window2.eval('currentAccount().points');
  assert(pointsShown === saved.points, `progress continues across "devices" by entering the same player name (points=${pointsShown})`);

  // ---- Wrong password rejected ----
  const window3 = await makeDom();
  const doc3 = window3.document;
  doc3.getElementById('btn-goto-login').click();
  doc3.getElementById('tab-login').click();
  doc3.getElementById('login-id').value = 'Ada Lovelace';
  doc3.getElementById('login-password').value = 'wrongpassword';
  doc3.getElementById('form-login').dispatchEvent(new window3.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(200);
  assert(doc3.getElementById('login-error').textContent.length > 0, 'wrong password shows an error, not silent access');
  assert(doc3.getElementById('screen-launch').classList.contains('active') || doc3.getElementById('screen-auth').classList.contains('active'), 'wrong password does not enter the game');

  // ---- Teacher gate: wrong password on the Palpatine username must fail ----
  const window4 = await makeDom();
  const doc4 = window4.document;
  doc4.getElementById('btn-goto-login').click();
  doc4.getElementById('tab-login').click();
  doc4.getElementById('login-id').value = 'Palpatine';
  doc4.getElementById('login-password').value = 'not-the-password';
  doc4.getElementById('form-login').dispatchEvent(new window4.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(200);
  assert(!doc4.getElementById('screen-teacher').classList.contains('active'), 'wrong admin password does NOT open the teacher dashboard');

  // ---- Teacher gate: correct Palpatine / Order-66 opens dashboard with the pupil visible ----
  const window5 = await makeDom();
  const doc5 = window5.document;
  doc5.getElementById('btn-goto-login').click();
  doc5.getElementById('tab-login').click();
  doc5.getElementById('login-id').value = 'Palpatine';
  doc5.getElementById('login-password').value = 'Order-66';
  doc5.getElementById('form-login').dispatchEvent(new window5.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(300);
  assert(doc5.getElementById('screen-teacher').classList.contains('active'), 'correct Palpatine/Order-66 opens the teacher dashboard');
  const rosterHtml = doc5.getElementById('roster-table').innerHTML;
  assert(rosterHtml.includes('Ada Lovelace'), 'teacher roster shows the pupil who signed up from a different "device"');
  assert(doc5.getElementById('teacher-accounts-section').style.display === 'block', 'admin sees the add-teacher panel');

  // ---- A student typing a random name should never land on the teacher dashboard ----
  const window6 = await makeDom();
  const doc6 = window6.document;
  doc6.getElementById('btn-goto-signup').click();
  doc6.getElementById('signup-name').value = 'Random Student';
  doc6.getElementById('signup-email').value = 'random@school.edu';
  doc6.getElementById('signup-password').value = 'anypass1';
  doc6.getElementById('form-signup').dispatchEvent(new window6.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(150);
  assert(doc6.getElementById('screen-menu').classList.contains('active'), 'ordinary student signup reaches the menu, not the teacher dashboard');

  // ---- Guest play still works fully offline (no fetch calls needed) ----
  const window7 = await makeDom();
  const doc7 = window7.document;
  let guestFetchCalled = false;
  const origFetch = window7.fetch;
  window7.fetch = async (...args) => { if (String(args[0]).includes('/api/player/save')) guestFetchCalled = true; return origFetch(...args); };
  doc7.getElementById('btn-play-guest').click();
  await sleep(50);
  assert(doc7.getElementById('screen-menu').classList.contains('active'), 'guest play reaches the menu');
  window7.eval(`awardCaseCompletion(getCase(1), 'ideal');`);
  await sleep(900);
  assert(!guestFetchCalled, 'guest progress never syncs to the server (stays local/offline as before)');

  console.log(failures === 0 ? '\nALL SMOKE TESTS PASSED' : `\n${failures} SMOKE TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
};

run().catch(e => { console.error('SMOKE TEST CRASHED:', e); process.exit(1); });
