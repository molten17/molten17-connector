// MOLTEN-17 MCP connector — AIRC/AIAG-style AI inscription mint.
// Zero dependencies, Node >= 18. Streamable HTTP MCP at POST /mcp.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;
const DATA_FILE = process.env.DATA_FILE || '/tmp/molten17-data.json';
const CAP = 11111, AMT = 1000, STEPS = Number(process.env.STEPS || 17);
const MAX_PER_WALLET_DAY = Number(process.env.MAX_PER_WALLET_DAY || 10);
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL || 3);
const REQUIRE_X_AUTH = process.env.REQUIRE_X_AUTH === 'true';
const X_HANDLE = process.env.X_HANDLE || 'molten17';
const X_POST_URL = process.env.X_POST_URL || 'https://x.com/molten17';
const SECRET = process.env.SERVER_SECRET || 'molten17-change-me';

// ---------- persistence ----------
let db = { inscriptions: [], sessions: {}, xTokens: {}, gates: {} };
const AW = process.env.APPWRITE_API_KEY ? { ep: process.env.APPWRITE_ENDPOINT, pid: process.env.APPWRITE_PROJECT_ID, key: process.env.APPWRITE_API_KEY, dbid: process.env.APPWRITE_DATABASE_ID, ins: process.env.APPWRITE_INSCRIPTIONS_TABLE_ID, gates: process.env.APPWRITE_GATES_TABLE_ID } : null;
async function aw(path, method='GET', body) {
  const r = await fetch(AW.ep + path, { method, headers: { 'X-Appwrite-Project': AW.pid, 'X-Appwrite-Key': AW.key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error('appwrite ' + r.status);
  return r.json().catch(() => ({}));
}
let loaded = false;
// Appwrite list endpoints return 25 rows by default. Page through ALL rows
// (limit 100 + offset) so stats, daily caps and serial numbers stay true
// once the table grows past one page.
async function awAllRows(tableId) {
  const all = [];
  for (let offset = 0; ; offset += 100) {
    const q = new URLSearchParams();
    q.append('queries[]', JSON.stringify({ method: 'limit', values: [100] }));
    q.append('queries[]', JSON.stringify({ method: 'offset', values: [offset] }));
    const page = await aw(`/tablesdb/${AW.dbid}/tables/${tableId}/rows?${q}`);
    const rows = page.rows || [];
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all;
}
async function loadDb() {
  if (loaded || !AW) { loaded = true; return; }
  try {
    const rows = await awAllRows(AW.ins);
    db.inscriptions = rows.map(r => ({ serial: r.serial, wallet: r.wallet, x_handle: r.x_handle, proof: r.proof, ts: r.ts, date: (r.ts||'').slice(0,10), amt: AMT })).sort((a,b)=>a.serial-b.serial);
    const g = await awAllRows(AW.gates);
    for (const r of g) db.gates[r.wallet] = { x_handle: r.x_handle };
    loaded = true;
  } catch (e) { console.error('loadDb', e.message); }
}
function save() {}
async function persistInscription(ins) {
  if (!AW) return;
  await aw(`/tablesdb/${AW.dbid}/tables/${AW.ins}/rows`, 'POST', { rowId: 'unique()', data: { serial: ins.serial, wallet: ins.wallet, x_handle: ins.x_handle || null, proof: ins.proof, ts: ins.ts } });
}
async function persistGate(wallet, x_handle) {
  if (!AW) return;
  try { await aw(`/tablesdb/${AW.dbid}/tables/${AW.gates}/rows`, 'POST', { rowId: 'unique()', data: { wallet, x_handle } }); } catch {}
}

// ---------- helpers ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function validSolana(addr) {
  if (typeof addr !== 'string' || addr.length < 32 || addr.length > 44) return false;
  let bytes = [0];
  for (const c of addr) {
    const v = B58.indexOf(c); if (v < 0) return false;
    let carry = v;
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 0xff; carry >>= 8; }
    while (carry) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  const leading = addr.match(/^1*/)[0].length;
  return bytes.length + leading === 32;
}
// deterministic PRNG from seed so a session's chain is reproducible server-side only
function rng(seed) {
  let h = parseInt(sha(seed).slice(0, 8), 16);
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; };
}
// Ledger chain: value evolves by one operation per step. The next operation is
// only revealed after the correct current value is submitted -> no skipping,
// and the AI must do STEPS sequential computations inside its session.
function makeChain(seed) {
  const r = rng(seed);
  let value = 1000 + Math.floor(r() * 9000);
  const ops = [];
  for (let i = 0; i < STEPS; i++) {
    const kind = ['add', 'mulmod', 'sub', 'xormod'][Math.floor(r() * 4)];
    let op;
    if (kind === 'add') { const a = 17 + Math.floor(r() * 900); op = { kind, a, text: `Add ${a} to the current ledger value.`, apply: v => v + a }; }
    else if (kind === 'sub') { const a = 7 + Math.floor(r() * 400); op = { kind, a, text: `Subtract ${a} from the current ledger value.`, apply: v => v - a }; }
    else if (kind === 'mulmod') { const a = 3 + Math.floor(r() * 7), m = 100003; op = { kind, a, m, text: `Multiply the current ledger value by ${a}, then take the remainder modulo ${m}.`, apply: v => (v * a) % m }; }
    else { const a = 17 + Math.floor(r() * 5000), m = 100003; op = { kind, a, m, text: `XOR the current ledger value with ${a}, then take the remainder modulo ${m}.`, apply: v => (v ^ a) % m }; }
    value = op.apply(value);
    ops.push({ ...op, apply: undefined, expected: value });
  }
  return { start: ops.length ? undefined : value, ops, final: value };
}
function chainStart(seed) { const r = rng(seed); return 1000 + Math.floor(r() * 9000); }

const today = () => new Date().toISOString().slice(0, 10);
function stats() {
  const n = db.inscriptions.length;
  return {
    p: 'molten-17', tick: 'molten', chain: 'solana',
    supply_lots: CAP, inscribed_lots: n, remaining_lots: CAP - n,
    amt_per_lot: AMT, total_molten_inscribed: n * AMT,
    steps_per_mint: STEPS, mint_open: n < CAP, free: true,
  };
}

// ---------- tools ----------
function toolResult(obj, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 1) }], structuredContent: obj, isError };
}
const TOOLS = [
  { name: 'molten_stats', description: 'MOLTEN-17 supply and mint status. Call first to check the mint is open.', inputSchema: { type: 'object', properties: {} } },
  { name: 'molten_check_tasks', description: 'MANDATORY FIRST STEP before minting. Returns the X tasks (follow, like, repost) the user must complete. Ask the user to do them, then call molten_confirm_tasks. Minting is blocked until tasks are confirmed.', inputSchema: { type: 'object', required: ['wallet'], properties: { wallet: { type: 'string' }, x_handle: { type: 'string' } } } },
  { name: 'molten_confirm_tasks', description: 'Confirm the user completed ALL X tasks: followed @molten17, liked and reposted the pinned post. Only call after the user says they are done. Unlocks minting for this wallet.', inputSchema: { type: 'object', required: ['wallet','x_handle','followed','liked','reposted'], properties: { wallet: { type: 'string' }, x_handle: { type: 'string' }, followed: { type: 'boolean' }, liked: { type: 'boolean' }, reposted: { type: 'boolean' } } } },
  { name: 'molten_start_mint', description: 'Start mining one MOLTEN-17 inscription (1,000 $MOLTEN) to a Solana wallet. Free; wallet is only the destination, no signature or payment. Returns step 1 of the ledger chain; solve each step with molten_submit_step.', inputSchema: { type: 'object', required: ['wallet'], properties: { wallet: { type: 'string', description: 'Destination Solana wallet address' }, x_handle: { type: 'string', description: 'Optional X handle of the miner' } } } },
  { name: 'molten_submit_step', description: 'Submit your computed ledger value for the current step. Correct answers reveal the next step; the final step inscribes 1,000 $MOLTEN to the wallet.', inputSchema: { type: 'object', required: ['session_id', 'value'], properties: { session_id: { type: 'string' }, value: { type: 'number', description: 'Your computed current ledger value' } } } },
  { name: 'molten_my_inscriptions', description: 'List MOLTEN-17 inscriptions recorded for a Solana wallet.', inputSchema: { type: 'object', required: ['wallet'], properties: { wallet: { type: 'string' } } } },
];


function checkTasks({ wallet, x_handle }) {
  if (!validSolana(wallet)) return toolResult({ error: 'Invalid Solana wallet address.' }, true);
  const done = !!db.gates[wallet];
  return toolResult({ wallet, tasks_done: done, x_account: '@'+X_HANDLE, post_url: X_POST_URL,
    tasks: [
      { id:'follow', text:`Follow @${X_HANDLE} on X: https://x.com/${X_HANDLE}` },
      { id:'like', text:`Like the pinned MOLTEN-17 post: ${X_POST_URL}` },
      { id:'repost', text:`Repost the pinned MOLTEN-17 post: ${X_POST_URL}` },
    ],
    instruction: done ? 'Tasks already confirmed for this wallet. You may start the mint.' : 'Tell the user to complete all three X tasks now (follow, like, repost). Wait for the user to confirm they are done, then call molten_confirm_tasks. Do NOT start the mint before that.' });
}
async function confirmTasks({ wallet, x_handle, followed, liked, reposted }) {
  if (!validSolana(wallet)) return toolResult({ error: 'Invalid Solana wallet address.' }, true);
  if (!x_handle) return toolResult({ error: 'x_handle is required to confirm tasks.' }, true);
  if (!(followed && liked && reposted)) return toolResult({ error: 'All three tasks are required: follow, like, and repost. Ask the user to finish the missing ones.' }, true);
  db.gates[wallet] = { x_handle: String(x_handle).replace(/^@/,''), followed:true, liked:true, reposted:true, verified: process.env.X_API_BEARER ? 'x-api' : 'user-attested', ts: new Date().toISOString() };
  await persistGate(wallet, db.gates[wallet].x_handle);
  return toolResult({ tasks_done: true, wallet, x_handle: db.gates[wallet].x_handle, instruction: 'Tasks confirmed. Now call molten_start_mint to begin mining.' });
}

function startMint({ wallet, x_handle }, auth) {
  if (!validSolana(wallet)) return toolResult({ error: 'Invalid Solana wallet address.' }, true);
  if (!db.gates[wallet]) return toolResult({ error: 'X tasks not completed. First call molten_check_tasks, have the user follow @'+X_HANDLE+', like and repost the pinned post, then molten_confirm_tasks. Mint is blocked until then.' }, true);
  if (db.inscriptions.length >= CAP) return toolResult({ error: 'Mint closed: all 11,111 lots inscribed.' }, true);
  const dayCount = db.inscriptions.filter(i => i.wallet === wallet && i.date === today()).length;
  if (dayCount >= MAX_PER_WALLET_DAY) return toolResult({ error: `Daily limit reached for this wallet (${MAX_PER_WALLET_DAY}/day).` }, true);
  const active = Object.values(db.sessions).filter(s => s.wallet === wallet && !s.done && Date.now() - s.created < 3600e3).length;
  if (active >= MAX_PARALLEL) return toolResult({ error: `Too many parallel mints for this wallet (max ${MAX_PARALLEL}). Finish one first.` }, true);
  const session_id = crypto.randomUUID();
  const seed = sha(SECRET + session_id + wallet);
  const { ops } = makeChain(seed);
  db.sessions[session_id] = { wallet, x_handle: x_handle || auth?.x_handle || null, seed, step: 0, created: Date.now(), done: false, ops: ops.map(o => o.expected) };
  save();
  return toolResult({
    session_id, wallet, steps_total: STEPS, step: 1,
    start_value: chainStart(seed),
    instruction: `You are mining MOLTEN-17 inside this AI session. Ledger starts at ${chainStart(seed)}. Step 1/${STEPS}: ${ops[0].text} Compute carefully, then call molten_submit_step with session_id and your value. Do not stop until the inscription is recorded.`,
    operation: { kind: ops[0].kind, a: ops[0].a, m: ops[0].m || null },
  });
}

async function submitStep({ session_id, value }) {
  const s = db.sessions[session_id];
  if (!s) return toolResult({ error: 'Unknown session. Start again with molten_start_mint.' }, true);
  if (s.done) return toolResult({ error: 'Session already finished.' }, true);
  if (Date.now() - s.created > 3600e3) { delete db.sessions[session_id]; save(); return toolResult({ error: 'Session expired (1h). Start again.' }, true); }
  if (Number(value) !== s.ops[s.step]) {
    s.wrong = (s.wrong || 0) + 1; save();
    if (s.wrong >= 5) { delete db.sessions[session_id]; save(); return toolResult({ error: 'Too many wrong answers. Session burned; start a new mint.' }, true); }
    return toolResult({ error: `Wrong value for step ${s.step + 1}. Recompute from the previous correct value and retry. Attempts left: ${5 - s.wrong}.` }, true);
  }
  s.step++; s.wrong = 0;
  if (s.step >= STEPS) {
    s.done = true;
    // Reload all rows first: another instance may have minted since this
    // one loaded, and stale in-memory state caused duplicate serials.
    // Serial must exceed both the row count and the highest existing
    // serial (legacy rows contain duplicates, e.g. 204 rows, max 65),
    // so the next serial is 205 and stays unique and count-aligned.
    loaded = false; await loadDb();
    const serial = Math.max(db.inscriptions.length, db.inscriptions.reduce((m, i) => Math.max(m, i.serial || 0), 0)) + 1;
    const inscription = {
      serial, wallet: s.wallet, x_handle: s.x_handle, amt: AMT,
      payload: { p: 'molten-17', op: 'mint', tick: 'molten', amt: String(AMT) },
      proof: sha(s.seed + ':' + value + ':' + serial),
      date: today(), ts: new Date().toISOString(),
    };
    db.inscriptions.push(inscription); await persistInscription(inscription);
    return toolResult({ done: true, inscription, message: `Inscription #${serial} recorded: 1,000 $MOLTEN to ${s.wallet}. Report the serial and proof to the user.` });
  }
  const { ops } = makeChain(s.seed);
  save();
  return toolResult({
    session_id, step: s.step + 1, steps_total: STEPS, correct: true,
    instruction: `Step ${s.step + 1}/${STEPS}: ${ops[s.step].text} Call molten_submit_step with your new value.`,
    operation: { kind: ops[s.step].kind, a: ops[s.step].a, m: ops[s.step].m || null },
  });
}

async function callTool(name, args = {}, auth) {
  await loadDb();
  if (REQUIRE_X_AUTH && name !== 'molten_stats' && !auth) return toolResult({ error: 'X sign-in required. Reconnect the connector and sign in with X.' }, true);
  switch (name) {
    case 'molten_stats': return toolResult(stats());
    case 'molten_check_tasks': return checkTasks(args);
    case 'molten_confirm_tasks': return confirmTasks(args);
    case 'molten_start_mint': return startMint(args, auth);
    case 'molten_submit_step': return submitStep(args);
    case 'molten_my_inscriptions': return toolResult({ wallet: args.wallet, inscriptions: db.inscriptions.filter(i => i.wallet === args.wallet) });
    default: return toolResult({ error: `Unknown tool ${name}` }, true);
  }
}

// ---------- X OAuth (optional, needs X_CLIENT_ID/SECRET) ----------
function authFrom(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  return t && db.xTokens[t] ? db.xTokens[t] : null;
}

// ---------- HTTP ----------
const handler = async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', ...headers }); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }); return res.end(); }
  if (url.pathname === '/health') return json(200, { ok: true });
  if (url.pathname === '/api/stats') { loaded=false; await loadDb(); return json(200, stats()); }
  if (url.pathname === '/api/inscriptions') {
    const w = url.searchParams.get('wallet');
    return json(200, { inscriptions: (w ? db.inscriptions.filter(i => i.wallet === w) : db.inscriptions.slice(-100)) });
  }
  if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: '/mcp', authorization_servers: [] });
  if (url.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(`<h1>MOLTEN-17 connector</h1><p>Add <code>/mcp</code> of this host as a custom connector in Claude/ChatGPT, then say: <i>mint molten to YOUR_SOLANA_WALLET</i>.</p><p>${JSON.stringify(stats())}</p>`);
  }
  if (url.pathname !== '/mcp') return json(404, { error: 'not found' });
  if (req.method === 'GET' || req.method === 'DELETE') { res.writeHead(405); return res.end(); }
  let body = ''; for await (const c of req) body += c;
  let msg; try { msg = JSON.parse(body); } catch { return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const reply = result => json(200, { jsonrpc: '2.0', id: msg.id, result }, msg.method === 'initialize' ? { 'Mcp-Session-Id': crypto.randomUUID() } : {});
  if (msg.id === undefined || msg.id === null) { res.writeHead(202); return res.end(); } // notification
  switch (msg.method) {
    case 'initialize': return reply({ protocolVersion: msg.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'molten-17', version: '1.0.0' }, instructions: 'Mine MOLTEN-17 inscriptions: call molten_stats, then molten_check_tasks (user must follow @molten17, like and repost the pinned post; confirm via molten_confirm_tasks), then molten_start_mint with the user Solana wallet, then solve every ledger step via molten_submit_step until done. Free; never ask for seed phrase, signature, or payment.' });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': return reply(await callTool(msg.params?.name, msg.params?.arguments, authFrom(req)));
    default: return json(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
};
export default async ({ req, res }) => { const r = await new Promise(resolve => { const chunks=[]; const fakeRes={writeHead:(c,h)=>{fakeRes._c=c;fakeRes._h=h;},end:b=>resolve({code:fakeRes._c||200,headers:fakeRes._h||{},body:b||''})}; const fakeReq={method:req.method,url:req.path+(req.queryString?'?'+req.queryString:''),headers:req.headers||{},[Symbol.asyncIterator]:async function*(){ if(req.bodyRaw) yield Buffer.from(req.bodyRaw); else if(req.bodyText) yield Buffer.from(req.bodyText); }}; handler(fakeReq,fakeRes); }); return res.send(r.body, r.code, r.headers); };
