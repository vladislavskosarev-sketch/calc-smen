/**
 * Cloudflare Worker для «Калькулятора смен».
 *
 * Принимает недельные итоги из мини-приложения, хранит их в KV
 * и раз в неделю присылает отчёт в Telegram (Cron Trigger).
 *
 * Переменные окружения:
 *   BOT_TOKEN — токен бота от @BotFather (Secret)
 *   KV        — привязка KV-пространства (Binding)
 */

const DEFAULT_RULES = {
  name: '',
  base: 120,
  longEnabled: true,
  longFrom: 10,
  longAmount: 60,
  dayEnabled: true,
  dayAmount: 15,
  weekEnabled: false,
  weekHours: 70,
  weekAmount: 0,
  weekLabel: 'За свой вел',
  manualBonus: false
};

const TZ_OFFSET_MS = 7 * 60 * 60 * 1000; // Новосибирск, UTC+7

const APP_URL = 'https://musical-taiyaki-91f1e7.netlify.app/';
const WEEKLY_CRON = '0 13 * * MON';

const DAY_DEFS = [
  { key: 'mon', label: 'ПН', bonus: true },
  { key: 'tue', label: 'ВТ', bonus: false },
  { key: 'wed', label: 'СР', bonus: false },
  { key: 'thu', label: 'ЧТ', bonus: false },
  { key: 'fri', label: 'ПТ', bonus: false },
  { key: 'sat', label: 'СБ', bonus: false },
  { key: 'sun', label: 'ВС', bonus: true }
];

const MONTHS = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'
];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS)
  });
}

function toHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** base64url (без паддинга) -> строка UTF-8. */
function fromBase64Url(value) {
  const s = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const binary = atob(s + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function hmac(keyBytes, msgBytes) {
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, msgBytes));
}

/** Проверка подписи initData из Telegram (без SDK). */
async function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const pairs = Array.from(params.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => k + '=' + v).join('\n');

  const enc = new TextEncoder();
  const secret = await hmac(enc.encode('WebAppData'), enc.encode(botToken));
  const signature = toHex(await hmac(secret, enc.encode(dataCheckString)));
  if (signature !== hash) return null;

  const authDate = Number(params.get('auth_date') || 0);
  if (authDate && Math.floor(Date.now() / 1000) - authDate > 86400) return { error: 'expired' };

  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch (e) { user = null; }
  if (!user || !user.id) return null;
  return user;
}

function fmtMoney(value) {
  const rounded = Math.round(value);
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0') + ' ₽';
}

function fmtNumber(value) {
  const rounded = Math.round(value * 100) / 100;
  const text = Math.abs(rounded - Math.round(rounded)) < 0.005
    ? String(Math.round(rounded))
    : String(rounded).replace('.', ',');
  return text;
}

function parseDateOnly(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** «2–8 декабря» или «29 декабря – 4 января». */
function weekLabel(weekStart) {
  const start = parseDateOnly(weekStart);
  if (start == null) return '';
  const end = start + 6 * 86400000;
  const s = new Date(start);
  const e = new Date(end);
  const sDay = s.getUTCDate();
  const eDay = e.getUTCDate();
  const sMonth = MONTHS[s.getUTCMonth()];
  const eMonth = MONTHS[e.getUTCMonth()];
  if (sMonth === eMonth) return sDay + '–' + eDay + ' ' + eMonth;
  return sDay + ' ' + sMonth + ' – ' + eDay + ' ' + eMonth;
}

function readDays(payload) {
  const map = {};
  const list = Array.isArray(payload && payload.days) ? payload.days : [];
  list.forEach(item => {
    if (item && DAY_DEFS.some(d => d.key === item.key)) map[item.key] = item;
  });
  return map;
}

function numOr(value, fallback) {
  const n = Number(value);
  return isFinite(n) && n >= 0 ? n : fallback;
}

function readOrderTypes(src, fallbackPrice) {
  const list = src && Array.isArray(src.orderTypes) ? src.orderTypes : [];
  const types = list
    .filter(t => t && (t.key === 'o' || t.key === 'o30'))
    .slice(0, 2)
    .map(t => ({
      key: t.key,
      label: String(t.label || (t.key === 'o30' ? '30 мин' : '15 мин')).slice(0, 20),
      price: numOr(t.price, t.key === 'o30' ? 55 : 45)
    }));
  if (types.length === 2) return types;
  return [{ key: 'o', label: 'Заказы', price: fallbackPrice }];
}

/** Правила компании из payload; старые клиенты без rules получают прежние 120/60/15. */
function readRules(payload) {
  const src = payload && payload.rules;
  const fallbackPrice = Math.max(0, Number(payload && payload.orderPrice) || 0);
  if (!src || typeof src !== 'object') {
    return Object.assign({}, DEFAULT_RULES, { orderTypes: readOrderTypes(null, fallbackPrice) });
  }
  return {
    name: String(src.name || '').slice(0, 40),
    base: numOr(src.base, DEFAULT_RULES.base),
    longEnabled: src.longEnabled !== false,
    longFrom: numOr(src.longFrom, DEFAULT_RULES.longFrom),
    longAmount: numOr(src.longAmount, DEFAULT_RULES.longAmount),
    dayEnabled: src.dayEnabled !== false,
    dayAmount: numOr(src.dayAmount, DEFAULT_RULES.dayAmount),
    weekEnabled: !!src.weekEnabled,
    weekHours: numOr(src.weekHours, DEFAULT_RULES.weekHours),
    weekAmount: numOr(src.weekAmount, DEFAULT_RULES.weekAmount),
    weekLabel: String(src.weekLabel || DEFAULT_RULES.weekLabel).slice(0, 40),
    manualBonus: !!src.manualBonus,
    orderTypes: readOrderTypes(src, fallbackPrice)
  };
}

function calcWeek(payload) {
  const rules = readRules(payload);
  const types = rules.orderTypes;
  const perOrder = Math.max(0, Number(payload && payload.orderPrice) || 0);
  const raw = readDays(payload);
  const totals = { hours: 0, orders: 0, hourPay: 0, orderPay: 0, weather: 0, happy: 0, weekBonus: 0, bonus: 0, sum: 0 };
  const days = [];

  DAY_DEFS.forEach(def => {
    const src = raw[def.key] || {};
    const h = Math.max(0, Number(src.h) || 0);
    const w = Math.max(0, Number(src.w) || 0);
    const x = Math.max(0, Number(src.x) || 0);

    let rate = rules.base;
    if (rules.longEnabled && h >= rules.longFrom) rate += rules.longAmount;
    if (rules.dayEnabled && def.bonus) rate += rules.dayAmount;

    const counts = {};
    let orders = 0;
    let orderPay = 0;
    types.forEach(t => {
      const c = Math.max(0, Number(src[t.key]) || 0);
      counts[t.key] = c;
      orders += c;
      orderPay += c * t.price;
    });

    const hourPay = h * rate;
    const sum = hourPay + orderPay + w + x;

    days.push({ key: def.key, label: def.label, h, o: counts.o || 0, o30: counts.o30 || 0, orders, w, x, rate, hourPay, orderPay, sum });

    totals.hours += h;
    totals.orders += orders;
    totals.hourPay += hourPay;
    totals.orderPay += orderPay;
    totals.weather += w;
    totals.happy += x;
    totals.sum += sum;
  });

  if (rules.weekEnabled && rules.weekAmount > 0 && totals.hours >= rules.weekHours) {
    totals.weekBonus = rules.weekAmount;
    totals.sum += totals.weekBonus;
  }
  totals.bonus = Math.max(0, Number(payload && payload.bonus) || 0);
  totals.sum += totals.bonus;

  return { orderPrice: perOrder, days, totals, rules };
}

function dayDef(key) {
  return DAY_DEFS.find(d => d.key === key) || { key: key, label: key || '', bonus: false };
}

function dayCount(day) {
  if (day.orders != null) return Number(day.orders) || 0;
  return (Number(day.o) || 0) + (Number(day.o30) || 0);
}

function dayTotal(day, rules, orderPrice) {
  const h = Number(day.h) || 0;
  const def = dayDef(day.key);
  let rate = Number(day.rate);
  if (!isFinite(rate)) {
    rate = rules.base;
    if (rules.longEnabled && h >= rules.longFrom) rate += rules.longAmount;
    if (rules.dayEnabled && def.bonus) rate += rules.dayAmount;
  }
  let orderPay = Number(day.orderPay);
  if (!isFinite(orderPay)) {
    const types = Array.isArray(rules.orderTypes) && rules.orderTypes.length
      ? rules.orderTypes
      : [{ key: 'o', price: Math.max(0, Number(orderPrice) || 0) }];
    orderPay = 0;
    types.forEach(t => {
      orderPay += (Number(day[t.key]) || 0) * (Number(t.price) || 0);
    });
  }
  return h * rate + orderPay + (Number(day.w) || 0) + (Number(day.x) || 0);
}

function buildMessage(weekStart, data) {
  const rules = data.rules || DEFAULT_RULES;
  const title = 'Итог за неделю ' + weekLabel(weekStart) + (rules.name ? ' · ' + rules.name : '');
  const lines = [title, ''];
  let hasDays = false;

  data.days.forEach(day => {
    const count = dayCount(day);
    if (!Number(day.h) && !count && !Number(day.w) && !Number(day.x)) return;
    hasDays = true;
    const parts = [];
    if (Number(day.h)) parts.push(fmtNumber(day.h) + ' ч');
    if (Number(day.o30)) {
      const types = Array.isArray(rules.orderTypes) ? rules.orderTypes : [];
      const l1 = types[0] ? types[0].label : '15 мин';
      const l2 = types[1] ? types[1].label : '30 мин';
      parts.push(fmtNumber(day.o) + ' × ' + l1 + ', ' + fmtNumber(day.o30) + ' × ' + l2);
    } else if (Number(day.o)) {
      parts.push(fmtNumber(day.o) + ' зак.');
    }
    const label = day.label || dayDef(day.key).label;
    const storedSum = Number(day.sum);
    const total = isFinite(storedSum) ? storedSum : dayTotal(day, rules, data.orderPrice);
    lines.push(label + ': ' + parts.join(', ') + ' — ' + fmtMoney(total));
  });

  if (!hasDays) return null;

  const t = data.totals;
  lines.push('');
  lines.push('ИТОГО: ' + fmtMoney(t.sum));
  lines.push('Часы ' + fmtNumber(t.hours) + ' · Заказы ' + fmtNumber(t.orders));
  lines.push('За смены ' + fmtMoney(t.hourPay) + ' · За заказы ' + fmtMoney(t.orderPay));
  lines.push('Погода ' + fmtMoney(t.weather) + ' · Счастливые ' + fmtMoney(t.happy));
  if (t.weekBonus) lines.push(rules.weekLabel + ': +' + fmtMoney(t.weekBonus));
  if (t.bonus) lines.push('Бонус недели: +' + fmtMoney(t.bonus));

  return lines.join('\n');
}

async function sendMessage(env, chatId, text, markup) {
  const payload = { chat_id: chatId, text: text, disable_web_page_preview: true };
  if (markup) payload.reply_markup = markup;
  const res = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return res.ok;
}

function weekKey(userId, weekStart) {
  return 'w:' + userId + ':' + weekStart;
}

async function storeWeek(env, userId, weekStart, payload, data) {
  const record = {
    weekStart: weekStart,
    orderPrice: data.orderPrice,
    days: data.days.map(d => ({
      key: d.key, label: d.label, h: d.h, o: d.o, o30: d.o30,
      orders: d.orders, w: d.w, x: d.x,
      rate: d.rate, hourPay: d.hourPay, orderPay: d.orderPay, sum: d.sum
    })),
    totals: data.totals,
    rules: data.rules,
    savedAt: new Date().toISOString()
  };
  await env.KV.put(weekKey(userId, weekStart), JSON.stringify(record));
  await env.KV.put('idx:' + userId, '1');
  return record;
}

/** Часовой пояс пользователя — нужен для напоминаний в 23:00 по местному времени. */
async function storeUser(env, userId, payload) {
  const tz = String((payload && payload.tz) || '').slice(0, 60);
  if (!tz) return;
  const offset = Number(payload && payload.tzOffset);
  const record = {
    tz: tz,
    tzOffset: isFinite(offset) ? offset : null,
    updatedAt: new Date().toISOString()
  };
  await env.KV.put('u:' + userId, JSON.stringify(record));
}

/** Понедельник предыдущей (завершившейся) недели в UTC-строке. */
function previousWeekStart(nowMs) {
  const local = new Date(nowMs + TZ_OFFSET_MS);
  const dow = (local.getUTCDay() + 6) % 7;
  const mondayThis = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - dow * 86400000;
  return new Date(mondayThis - 7 * 86400000).toISOString().slice(0, 10);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ ok: true });
    }

    // Самопроверка: жив ли токен и достаёт ли воркер до Telegram. Токен наружу не отдаётся.
    if (request.method === 'GET' && url.pathname === '/api/selftest') {
      try {
        const res = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/getMe');
        const data = await res.json();
        if (data && data.ok) {
          return json({ ok: true, bot: data.result.username || null });
        }
        return json({ ok: false, error: (data && data.description) || 'telegram_error' });
      } catch (e) {
        return json({ ok: false, error: 'network', detail: String((e && e.message) || e) });
      }
    }

    if (url.pathname !== '/api/save' && url.pathname !== '/api/report' && url.pathname !== '/api/hello') {
      return json({ ok: false, error: 'not_found' }, 404);
    }

    let payload = null;
    if (request.method === 'GET') {
      const d = url.searchParams.get('d');
      if (d) {
        try { payload = JSON.parse(fromBase64Url(d)); } catch (e) { payload = null; }
      }
    } else if (request.method === 'POST') {
      try { payload = await request.json(); } catch (e) { payload = null; }
    } else {
      return json({ ok: false, error: 'not_found' }, 404);
    }
    if (!payload) return json({ ok: false, error: 'bad_json' }, 400);

    const user = await verifyInitData(payload.initData, env.BOT_TOKEN);
    if (!user) return json({ ok: false, error: 'bad_signature' }, 401);
    if (user.error) return json({ ok: false, error: user.error }, 401);

    await storeUser(env, user.id, payload);
    if (url.pathname === '/api/hello') {
      return json({ ok: true });
    }

    const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(String(payload.weekStart || ''))
      ? payload.weekStart
      : previousWeekStart(Date.now());

    const data = calcWeek(payload);
    await storeWeek(env, user.id, weekStart, payload, data);

    if (url.pathname === '/api/save') {
      return json({ ok: true, totals: data.totals });
    }

    const text = buildMessage(weekStart, data);
    if (!text) return json({ ok: false, error: 'empty_week' }, 200);

    const sent = await sendMessage(env, user.id, text);
    return json({ ok: sent, totals: data.totals, text: sent ? undefined : text });
  },

  async scheduled(event, env) {
    const cron = event && event.cron;
    if (cron === WEEKLY_CRON || cron === '0 13 * * 1') {
      await sendWeekly(env);
      return;
    }
    await sendReminders(env);
  }
};

async function sendWeekly(env) {
  const weekStart = previousWeekStart(Date.now());
  const index = await env.KV.list({ prefix: 'idx:' });

  for (const entry of index.keys) {
    const userId = entry.name.slice(4);
    const raw = await env.KV.get(weekKey(userId, weekStart));
    if (!raw) continue;

    let record = null;
    try { record = JSON.parse(raw); } catch (e) { continue; }

    const text = buildMessage(weekStart, record);
    if (!text) continue;

    try { await sendMessage(env, userId, text); } catch (e) { /* следующий пользователь */ }
  }
}

function localNow(tz, nowMs) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    });
    const parts = {};
    fmt.formatToParts(new Date(nowMs)).forEach(p => {
      if (p.type !== 'literal') parts[p.type] = p.value;
    });
    let hour = Number(parts.hour);
    if (hour === 24) hour = 0;
    return {
      date: parts.year + '-' + parts.month + '-' + parts.day,
      hour: hour,
      minute: Number(parts.minute)
    };
  } catch (e) { return null; }
}

function shiftDate(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dateLabelRu(dateStr) {
  try {
    const d = new Date(dateStr + 'T12:00:00Z');
    const dayMonth = new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'UTC', day: 'numeric', month: 'long'
    }).format(d);
    const weekday = new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'UTC', weekday: 'long'
    }).format(d);
    return dayMonth + ' (' + weekday + ')';
  } catch (e) { return dateStr; }
}

/** Напоминание в 23:00 по местному времени: проверить и дополнить вчерашний день. */
async function sendReminders(env) {
  const now = Date.now();
  const index = await env.KV.list({ prefix: 'u:' });

  for (const entry of index.keys) {
    const userId = entry.name.slice(2);
    let meta = null;
    try { meta = JSON.parse((await env.KV.get(entry.name)) || 'null'); } catch (e) { continue; }
    if (!meta || !meta.tz) continue;

    const local = localNow(meta.tz, now);
    if (!local || local.hour !== 23 || local.minute >= 15) continue;

    const prev = shiftDate(local.date, -1);
    const dedupe = 'r:' + userId + ':' + local.date;
    if (await env.KV.get(dedupe)) continue;
    await env.KV.put(dedupe, '1', { expirationTtl: 259200 });

    const text = 'Напоминание: внесите или проверьте данные за ' + dateLabelRu(prev) +
      ' — часы, заказы, погоду и счастливые.';
    const markup = { inline_keyboard: [[{ text: 'Открыть калькулятор', web_app: { url: APP_URL } }]] };
    try { await sendMessage(env, userId, text, markup); } catch (e) { /* следующий пользователь */ }
  }
}

export { verifyInitData, calcWeek, buildMessage, weekLabel, previousWeekStart, localNow, shiftDate, sendReminders };
