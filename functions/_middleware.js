import { verifyTurnstile } from './_lib/turnstile.js';
import { authAbuseResponse } from './_lib/auth-abuse.js';
import { explicitPauseResponse } from './_lib/jenny-pause.js';
// TWERKHUB · global middleware for every HTML page (existing and future), one implementation:
//  1) adults-only disclaimer at the end of <body>
//  2) first-party visit tracking (anonymous visitor cookie, country from Cloudflare, no IP stored)
//  3) tracker + owner-only counter scripts
import { authenticate } from './_lib/auth.js';
import { init, parseUA, isBot, cookie, OWNER } from './_lib/analytics.js';
const DISC = '<div class="twk-disc" role="note" style="margin:0;padding:18px 16px;border-top:1px solid rgba(255,255,255,.12);background:#000;color:#9d9db0;font:11px/1.6 system-ui,Arial,sans-serif;text-align:center;letter-spacing:.02em"><b style="color:#fff">18+ ADULTS ONLY.</b> If you are under 18 you cannot enter this site. All performers in Twerkhub original content are 18 or older and appear under a written agreement.</div>';

const NAV_CREATORS = '<a href="/creators">Creators</a>', NAV_NOVINHAS = '<a class="nv-navlogo" href="/novinhas/" aria-label="Novinhas"><span>Novinhas</span></a>';
const NAV_NOVINHAS_CSS = '<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Dancing+Script:wght@700&display=swap"><style>.tn2 .twk-coin{flex:none!important;flex-shrink:0!important;min-width:max-content}.tn2 a.nv-navlogo{font:700 24px/1 "Dancing Script","Pacifico",cursive!important;white-space:nowrap;letter-spacing:0!important;text-transform:none!important;padding-top:0!important;padding-bottom:0!important}.tn2 a.nv-navlogo span{background:linear-gradient(180deg,#ffb3d6,#ff4f9a);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent;filter:drop-shadow(0 0 8px rgba(255,79,154,.45));display:inline-block;padding:0 2px}.tn2 a.nv-navlogo:hover span{filter:drop-shadow(0 0 12px rgba(255,79,154,.8)) brightness(1.1)}.tn2 nav a.nv-navlogo{font-size:24px!important}</style>';
function novinhasNav(h) { if (h.indexOf(NAV_CREATORS) < 0) return h; return h.replace(/<div class="tn2-lk">[\s\S]*?<\/div>/, (x) => x.replace(NAV_CREATORS, NAV_NOVINHAS)).replace(/<details><summary[\s\S]*?<\/details>/, (x) => x.replace(NAV_CREATORS, NAV_NOVINHAS)); }
// Límite diario de uso (1 h/día, hora Buenos Aires) para visitantes puntuales pedido por el dueño. Las reglas (vid / iph / uid) viven en la tabla privada tw_daily_limits de D1, no en el código. Coincide por cookie de navegador o por hash de IP y suma el tiempo de todas sus señales.
let LIMIT_CACHE = { at: 0, rules: [] };
async function dailyLimit(request, env, url) {
  try {
    if (!env.DB || request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin/') || !(request.headers.get('accept') || '').includes('text/html')) return null;
    const now = Date.now();
    if (now - LIMIT_CACHE.at > 60000) { LIMIT_CACHE = { at: now, rules: [] }; try { LIMIT_CACHE.rules = (await env.DB.prepare('SELECT kind,value,secs FROM tw_daily_limits').all()).results || []; } catch (e) {} }
    const rules = LIMIT_CACHE.rules; if (!rules.length) return null;
    let iph = ''; const ip = request.headers.get('CF-Connecting-IP') || '';
    if (ip) { const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((env.IP_HASH_SALT || 'twerkhub-ip-v1') + '|' + ip)); iph = Array.from(new Uint8Array(buf)).slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join(''); }
    const twv = cookie(request, 'twv');
    const hit = rules.find(r => (r.kind === 'vid' && twv && r.value === twv) || (r.kind === 'iph' && iph && r.value === iph));
    if (!hit) return null;
    const vids = rules.filter(r => r.kind === 'vid').map(r => r.value), iphs = rules.filter(r => r.kind === 'iph').map(r => r.value), uids = rules.filter(r => r.kind === 'uid').map(r => r.value);
    const dayStart = Math.floor((now - 10800000) / 86400000) * 86400000 + 10800000, ph = a => a.length ? a.map(() => '?').join(',') : "''";
    const q = 'SELECT COALESCE(SUM(dur),0) s FROM tw_hits WHERE ts >= ? AND (vid IN (' + ph(vids) + ') OR iph IN (' + ph(iphs) + ') OR uid IN (' + ph(uids) + '))';
    const r = await env.DB.prepare(q).bind(dayStart, ...vids, ...iphs, ...uids).first();
    return { left: Math.max(0, Number(hit.secs || 3600) - Number(r && r.s || 0)), reset: dayStart + 86400000 };
  } catch (e) { return null; }
}
const LIMIT_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Daily limit reached</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#000;color:#f5f5f7;font:16px/1.6 system-ui,Arial,sans-serif;text-align:center;padding:24px"><div><h1 style="color:#f5c542;font-size:24px">Daily limit reached</h1><p>You used your 1 hour of access for today. Come back tomorrow.<br>Alcanzaste tu l\u00edmite diario de 1 hora. Volv\u00e9 ma\u00f1ana.</p></div></body></html>';
export async function onRequest(context) {
  // SEO: las copias en *.pages.dev (fase-2-production, alexia-twerk-web-clean, previews) no deben indexarse; 301 al dominio real, misma ruta y query.
  { const u = new URL(context.request.url); if (u.hostname.endsWith('.pages.dev')) return Response.redirect('https://twerkhub.lat' + u.pathname + u.search, 301); }
  const paused = await explicitPauseResponse(context.request);
  if (paused) return paused;
  const limited = await authAbuseResponse(context);
  if (limited) return limited;
  const authPath = new URL(context.request.url).pathname.replace(/\/+$/, '');
  if (context.request.method === 'POST' && ['/api/auth/signin', '/api/auth/signup'].includes(authPath)) {
    let body; try { body = await context.request.clone().json(); } catch { body = {}; }
    const challenge = await verifyTurnstile(context.request, context.env, body.turnstileToken, authPath.endsWith('/signup') ? 'signup' : 'signin');
    if (challenge) return challenge;
  }
  const lim = await dailyLimit(context.request, context.env, new URL(context.request.url));
  if (lim && lim.left <= 0) return new Response(LIMIT_PAGE, { status: 429, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Retry-After': String(Math.max(60, Math.round((lim.reset - Date.now()) / 1000))) } });
  let res = await context.next();
  if (context.authQuota) {
    const headers = new Headers(res.headers);
    headers.set('X-RateLimit-Limit', String(context.authQuota.limit));
    headers.set('X-RateLimit-Remaining', String(context.authQuota.remaining));
    headers.set('X-RateLimit-Reset', String(context.authQuota.reset));
    res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  let spare = null;
  try {
    const { request, env } = context;
    const url = new URL(request.url);
    const ct = res.headers.get('content-type') || '';
    if (request.method !== 'GET' || url.pathname.startsWith('/api/') || !ct.includes('text/html') || !res.body || res.status !== 200) return res;
    try { spare = res.clone(); } catch (e) {}
    const html = (await res.text()).replace(/supabase-config\.js(?:\?[^"'<>\s]*)?/g, 'supabase-config.js?v=20261103-confirm').replace(/twerkhub-auth\.js(?:\?[^"'<>\s]*)?/g, 'twerkhub-auth.js?v=20261107-novinhas-return').replace(/twk-stats-btn\.js(?:\?[^"'<>\s]*)?/g, 'twk-stats-btn.js?v=20261118-gd3');
    const page = novinhasNav(html);
    const ua = request.headers.get('user-agent') || '';
    const track = env.DB && !isBot(ua) && cookie(request, 'twx') !== '1' && !url.pathname.startsWith('/admin/');
    let add = html.includes('class="twk-disc"') ? '' : DISC;
    const h = new Headers(res.headers);
    if (track) {
      let vid = cookie(request, 'twv'); const isNew = vid ? 0 : 1;
      if (!vid) { vid = crypto.randomUUID(); h.append('Set-Cookie', 'twv=' + vid + '; Max-Age=63072000; Path=/; SameSite=Lax; Secure'); }
      const hid = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      const cf = request.cf || {};
      let reg = 0, owner = false, uid = null; try { const p = await authenticate(request, env); reg = p && p.sub ? 1 : 0; uid = reg ? String(p.sub) : null; if (reg) { const u = await env.DB.prepare('SELECT email FROM profiles WHERE id = ?').bind(p.sub).first(); owner = !!u && String(u.email).toLowerCase() === OWNER; } } catch (e) {}
      let ref = ''; try { const r = request.headers.get('referer'); if (r) { const rh = new URL(r).hostname.replace(/^www\./, ''); if (rh !== url.hostname.replace(/^www\./, '')) ref = rh; } } catch (e) {}
      const utm = url.searchParams.get('utm_source'); if (utm) ref = (ref ? ref + ' · ' : '') + 'utm:' + utm.slice(0, 30);
      // En la página de video se guarda también el video/canal (?c=..&v=..) para saber qué se mira; se descartan utm/fbclid y similares.
      let hitPath = url.pathname.slice(0, 200);
      if (url.pathname.replace(/\/+$/, '') === '/novinhas/canal') {
        const channel = url.searchParams.get('c') || '';
        if (/^[a-z0-9-]{2,60}$/.test(channel)) hitPath = (url.pathname + '?c=' + channel).slice(0, 200);
      }
      if (url.pathname.indexOf('/novinhas/watch') === 0) { const keep = []; url.searchParams.forEach((val, k) => { if (/^[a-z_]{1,12}$/i.test(k) && !/^(utm_|fbclid|gclid|ref)/i.test(k) && keep.length < 3) keep.push(k + '=' + String(val).slice(0, 40)); }); if (keep.length) hitPath = (hitPath + '?' + keep.join('&')).slice(0, 200); }
      const rankingSlug = url.pathname.replace(/\/+$/, '') === '/novinhas/canal' ? url.searchParams.get('c') || '' : '';
      const u = parseUA(ua), lang = (request.headers.get('accept-language') || '').split(',')[0].slice(0, 10);
      context.waitUntil((async () => {
        if (owner) return; try { await init(env.DB); const seenAt = Date.now();
        let iph = null; try { const ip = request.headers.get('CF-Connecting-IP') || ''; if (ip) { const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((env.IP_HASH_SALT || 'twerkhub-ip-v1') + '|' + ip)); iph = Array.from(new Uint8Array(buf)).slice(0, 8).map(x => x.toString(16).padStart(2, '0')).join(''); } } catch (e) {}
        await env.DB.prepare('INSERT INTO tw_hits (hid, ts, last_active, vid, path, country, region, city, tz, device, browser, os, lang, ref, is_new, reg, lat, lon, uid, iph) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(hid, seenAt, seenAt, vid, hitPath, cf.country || '', cf.region || '', cf.city || '', cf.timezone || '', u.device, u.browser, u.os, lang, ref, isNew, reg, cf.latitude ? Math.round(cf.latitude * 10) / 10 : null, cf.longitude ? Math.round(cf.longitude * 10) / 10 : null, uid, iph).run(); } catch (e) {}
        if (rankingSlug && /^[a-z0-9-]{2,60}$/.test(rankingSlug) && env.NOVINHAS_VIDEOS) {
          try {
            const manifest = await env.NOVINHAS_VIDEOS.get(rankingSlug + '/_videos.json');
            if (manifest) { const data = await manifest.json(); if (Array.isArray(data.videos)) await env.DB.prepare('INSERT INTO tw_events (ts,hid,vid,name,detail) VALUES (?,?,?,?,?)').bind(seenAt,hid,vid,'nov_channel_view',rankingSlug).run(); }
          } catch (e) {}
        }
      })());
      add += '<script>window.__twh="' + hid + '"</script><script src="/assets/twerkhub-track.js?v=12" defer></script>';
      add += '<script src="/assets/twerkhub-account-choice.js?v=2" defer></script>';
    }
    if (lim) add += '<script>(function(){var e=Date.now()+' + (lim.left * 1000) + ',d=document.createElement("div");d.style.cssText="position:fixed;right:12px;bottom:12px;z-index:2147483000;background:#000;border:1px solid #f5c542;color:#f5c542;font:600 13px system-ui,Arial,sans-serif;padding:8px 12px;border-radius:999px;box-shadow:0 2px 12px rgba(0,0,0,.6)";function t(){var l=Math.max(0,Math.round((e-Date.now())/1000));d.textContent="Time left today "+Math.floor(l/60)+":"+String(l%60).padStart(2,"0");if(l<=0)location.reload()}t();setInterval(t,1000);document.addEventListener("DOMContentLoaded",function(){document.body.appendChild(d)});if(document.body)document.body.appendChild(d)})()</script>';
    add += '<script src="/assets/twerkhub-counter.js?v=20261114-stats2" defer></script>';
    add += '<script>(function(){document.querySelectorAll(".tn2-lk a,.tn2 details nav a,.tf2 a").forEach(function(a){var h=a.getAttribute("href")||"";if(h.indexOf("/membership")===0||h.indexOf("/pt/membership")===0){a.href="/tokens/";a.textContent="BALANCE"}})})();</script>';
    if (!html.includes('/assets/twk-ui.css')) add += '<link rel="stylesheet" href="/assets/twk-ui.css?v=1">';
    if (!html.includes('/assets/twk-helpbot.js')) add += '<script src="/assets/twk-helpbot.js?v=3" defer></script>';
    if (!html.includes('/assets/twk-stats-btn.js')) add += '<script src="/assets/twk-stats-btn.js?v=20261118-gd3" defer></script>';
    if (page.indexOf('class="nv-navlogo"') >= 0) add += NAV_NOVINHAS_CSS;
    const i = page.lastIndexOf('</body>');
    const out = i >= 0 ? page.slice(0, i) + add + page.slice(i) : page + add;
    h.delete('content-length'); h.delete('content-encoding'); h.delete('etag');
    return new Response(out, { status: res.status, statusText: res.statusText, headers: h });
  } catch (e) {
    return spare || res;
  }
}
