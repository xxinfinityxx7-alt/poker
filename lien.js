// Lien internet : ouvre un tunnel, VÉRIFIE qu'il marche de l'extérieur, et seulement alors le donne.
'use strict';
const { spawn } = require('child_process'), https = require('https'), dns = require('dns'), fs = require('fs'), path = require('path');
const WebSocket = require('ws');
const wait = ms => new Promise(r => setTimeout(r, ms));

// Cherche l'adresse chez des DNS publics (sans passer par la box, qui garderait un « introuvable » en mémoire).
// -> ip, '' si le nom n'existe pas, null si internet ne répond pas
function doh(ip, url) {
  return new Promise(ok => {
    const q = https.get({ host: ip, path: url, headers: { accept: 'application/dns-json' }, timeout: 6000 }, r => {
      let b = ''; r.on('data', d => { b += d; }); r.on('end', () => {
        try { const j = JSON.parse(b), a = (j.Answer || []).find(x => x.type === 1); ok(a ? a.data : j.Status === 0 || j.Status === 3 ? '' : null); } catch { ok(null); }
      });
    });
    q.on('timeout', () => q.destroy()); q.on('error', () => ok(null));
  });
}
// Demande directement au serveur qui gère l'adresse : pas de « introuvable » gardé en mémoire ailleurs
async function direct(host) {
  if (!host.endsWith('.trycloudflare.com')) return null;
  try {
    const ns = []; for (const n of await dns.promises.resolveNs('trycloudflare.com')) ns.push(...await dns.promises.resolve4(n).catch(() => []));
    if (!ns.length) return null;
    const q = new dns.promises.Resolver({ timeout: 3000, tries: 2 }); q.setServers(ns);
    return (await q.resolve4(host))[0];
  } catch (e) { return e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? '' : null; }
}
async function resolve(host) {
  const d = await direct(host); if (d !== null) return d;
  for (const [ip, p] of [['1.1.1.1', '/dns-query'], ['8.8.8.8', '/resolve']]) { const r = await doh(ip, `${p}?name=${host}&type=A`); if (r !== null) return r; }
  return new Promise(ok => dns.resolve4(host, (e, a) => ok(a && a[0] || (e && e.code === 'ENOTFOUND' ? '' : null))));
}
// Se connecte au jeu comme le ferait un pote
function play(url, ip) {
  return new Promise(ok => {
    const w = new WebSocket(url.replace('https', 'wss') + '/ws', { origin: url, handshakeTimeout: 8000, lookup: (h, o, cb) => (o && o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)) });
    const t = setTimeout(() => { w.terminate(); ok(false); }, 10000), end = v => { clearTimeout(t); ok(v); };
    w.on('message', m => { let g = false; try { g = JSON.parse(m).t === 'urls'; } catch {} end(g); w.close(); });
    w.on('error', () => end(false)); w.on('close', () => end(false));
  });
}
async function check(url, note = () => {}) {
  const ip = await resolve(new URL(url).host);
  if (!ip) { note(ip === null ? 'DNS injoignable, vérification impossible' : "adresse pas encore connue du DNS"); return ip === null ? null : false; }
  const ok = await play(url, ip); note('adresse ' + ip + ', connexion au jeu : ' + (ok ? 'OK' : 'échec')); return ok;
}

function providers(port) {
  const e = process.env, pf = [e['ProgramFiles(x86)'], e.ProgramFiles].filter(Boolean).map(d => path.join(d, 'cloudflared', 'cloudflared.exe'));
  if (e.LOCALAPPDATA) pf.push(path.join(e.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'));
  const cf = pf.find(p => fs.existsSync(p)) || 'cloudflared', re = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;
  const a = ['tunnel', '--no-autoupdate', '--url', 'http://localhost:' + port];
  return [
    // démarrés en même temps ; dans chaque groupe, l'option suivante sert si la précédente n'arrive pas à se connecter
    [{ name: 'localhost.run', exe: 'ssh', args: ['-T', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', '-o', 'ExitOnForwardFailure=yes', '-R', '80:localhost:' + port, 'nokey@localhost.run'], re: /https:\/\/(?:[a-z0-9-]+\.)+lhr\.life/g }],
    [{ name: 'Cloudflare', exe: cf, args: a, re, ready: /Registered tunnel connection/, ok: 1800000 }, // son adresse peut mettre de longues minutes à apparaître
      { name: 'Cloudflare (mode compatible)', exe: cf, args: [...a, '--protocol', 'http2'], re, ready: /Registered tunnel connection/, ok: 1800000 }], // pour les box qui bloquent le premier mode
  ];
}

// onState({ state: 'wait' | 'ok' | 'none', url })
function openLink({ port, onState, file, log = console.log, list = providers(port), test = check, T = {} }) {
  const t = { url: 30000, ready: 45000, first: 4000, ok: 120000, step: 5000, watch: 30000, retry: 20000, none: 90000, ...T };
  const L = { hosts: new Set() }, procs = new Set(), good = new Map(); // good : service -> lien vérifié
  let stop = false, cur = null, state = 'wait';
  const note = x => { if (file) try { if (fs.existsSync(file) && fs.statSync(file).size > 3e5) fs.writeFileSync(file, ''); fs.appendFileSync(file, new Date().toISOString() + ' ' + x + '\n'); } catch {} };
  note('=== démarrage, port ' + port + ', node ' + process.version + ', ' + process.platform);
  process.on('exit', () => { stop = true; for (const c of procs) c.kill(); });
  const set = (s, url) => { if (s !== state || url !== cur) { state = s; cur = url; note('état : ' + s + ' ' + (url || '')); onState({ state: s, url }); } };
  const choose = () => { // on garde le lien donné tant qu'il marche, sinon on passe à l'autre
    const all = [...good.values()];
    if (all.includes(cur)) return;
    if (all.length) { set('ok', all[0]); log('\n  LIEN VÉRIFIÉ, à envoyer à tes potes : ' + all[0] + '\n'); }
    else if (cur) { log('  Le lien a été coupé, j\'en prépare un nouveau.'); set('wait', null); late(); }
  };
  const late = () => setTimeout(() => { if (!cur && !stop) { set('none', null); log('  Toujours pas de lien internet, je continue d\'essayer (le wifi marche).'); } }, t.none).unref();
  late();

  async function one(p) { // 'bloqué' si le service ne se connecte pas, sinon se termine quand le lien est mort
    let url = null, dead = false, out = '', ready = !p.ready, c;
    note('--- ' + p.name + ' : ' + p.exe + ' ' + p.args.join(' '));
    try { c = spawn(p.exe, p.args, { windowsHide: true }); } catch (e) { note(p.name + ' impossible à lancer : ' + e.message); return 'bloqué'; }
    procs.add(c);
    const over = x => { dead = true; procs.delete(c); if (x) note(p.name + ' ' + x); };
    c.on('error', e => over('erreur : ' + e.message)); c.on('exit', k => over('arrêté, code ' + k));
    const re = new RegExp(p.re.source, 'g');
    const read = b => {
      const x = String(b).replace(/\x1b\[[0-9;]*m/g, ''); // sans les couleurs (ni le QR code dessiné dans le texte)
      for (const l of x.split('\n')) if (l.trim()) note(p.name + ' > ' + l.trimEnd().slice(0, 300));
      out = (out + x).slice(-8000);
      const m = out.match(re); if (m) { url = m[m.length - 1]; L.hosts.add(new URL(url).host); } // certains services changent d'adresse en route
      if (p.ready && p.ready.test(out)) ready = true;
    };
    c.stdout.on('data', read); c.stderr.on('data', read); c.stdin.on('error', () => {});
    const end = v => { if (!dead) c.kill(); good.delete(p); choose(); return v; };
    for (let s = Date.now(); !url && !dead && Date.now() - s < t.url;) await wait(100);
    if (!url || dead) return end('bloqué');
    for (let s = Date.now(); !ready && !dead && Date.now() - s < t.ready;) await wait(100);
    if (!ready || dead) return end('bloqué');
    log('  ' + p.name + ' a créé un lien, je vérifie qu\'il marche…');
    while (!dead && !stop) {
      const u = url; let ok = false, no = 0;
      await wait(t.first);
      for (let s = Date.now(); !ok && !dead && url === u && Date.now() - s < (p.ok || t.ok);) {
        const v = await test(u, x => note(p.name + ' : ' + x)); ok = v === true; if (v === false) no++;
        if (!ok && !no && Date.now() - s > t.ok / 4) { ok = true; note(p.name + ' : vérification impossible mais service connecté, lien donné quand même'); }
        if (!ok) await wait(t.step);
      }
      if (url !== u) continue;
      if (!ok || dead) return end();
      good.set(p, u); choose();
      for (let bad = 0; !dead && url === u && bad < 3;) { // surveillance ; une coupure d'internet chez toi (null) ne compte pas
        for (let s = Date.now(); !dead && url === u && Date.now() - s < t.watch;) await wait(Math.min(500, t.watch));
        if (dead || url !== u) break;
        const r = await test(u, x => { if (!x.endsWith('OK')) note(p.name + ' surveillance : ' + x); });
        bad = r === false ? bad + 1 : r ? 0 : bad;
        if (bad >= 3) return end();
      }
      good.delete(p); if (!dead) choose();
    }
    return end();
  }
  for (const group of list) (async () => {
    for (let n = 0, pause = t.retry; !stop;) {
      const r = await one(group[n]);
      if (r === 'bloqué') n = (n + 1) % group.length;
      pause = r === 'bloqué' ? Math.min(pause * 1.5, 120000) : t.retry;
      await wait(pause);
    }
  })();
  return L;
}
module.exports = { openLink, check, resolve, play };
