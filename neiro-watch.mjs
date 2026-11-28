#!/usr/bin/env node
// Следит за госоплачиваемым временем (Valsts apmaksāts laiks) к неврологу во ВСЕХ учреждениях
// на eveselibaspunkts.lv (VCA, RAKUS, Страдиня, ARS, RVC, Jūrmalas slimnīca и т.д.)
// в Риге и окрестностях. Присылает уведомление в Telegram, когда появляется новое или более раннее время.
// Node 18+, без зависимостей.
//
// Переменные окружения:
//   TELEGRAM_TOKEN    — токен бота от @BotFather
//   TELEGRAM_CHAT_ID  — ваш chat id
//   STATE_FILE        — (необязательно) путь к файлу состояния, по умолчанию ./neiro-state.json
//   PLACES            — (необязательно) города через запятую, перекрывает список ниже
//   RADIUS_KM         — (необязательно) радиус от центра Риги для клиник без адреса, по умолчанию 30
//   MAX_DAYS          — (необязательно) на сколько дней вперёд искать, по умолчанию 45
//   MAX_DATE          — (необязательно) YYYY-MM-DD: жёсткая граница вместо MAX_DAYS

import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';

const SERVICE = '16'; // Neirologa konsultācija
const BASE = 'https://eveselibaspunkts.lv';
const RIGA = { lat: 56.9496, lon: 24.1052 };
const GOV = 'GovernmentPaidTime';

const PLACES = (process.env.PLACES ||
  'Rīga,Jūrmala,Olaine,Salaspils,Mārupe,Ķekava,Baloži,Ādaži,Ulbroka,Ropaži,Stopiņi,Babīte,Piņķi,Carnikava'
).split(',').map(s => norm(s.trim())).filter(Boolean);
const RADIUS_KM = Number(process.env.RADIUS_KM || 30);
const MAX_DAYS = Number(process.env.MAX_DAYS || 45);
const MAX_DATE = process.env.MAX_DATE
  ? new Date(process.env.MAX_DATE + 'T23:59:59Z')
  : (MAX_DAYS > 0 ? new Date(Date.now() + MAX_DAYS * 864e5) : null);
const STATE_FILE = process.env.STATE_FILE || new URL('./neiro-state.json', import.meta.url).pathname;

function norm(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function distKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function inArea(inst) {
  const addr = norm(inst.address);
  if (addr) return PLACES.some(p => addr.includes(p));
  // Нет адреса (например, «visas filiāles») — смотрим по координатам
  const { latitude: lat, longitude: lon } = inst;
  return lat && lon && distKm(RIGA, { lat, lon }) <= RADIUS_KM;
}

// Даты на сайте в UTC: "2027-05-17 12:00:00.000" или "2027-05-17T12:00:00.000000Z"
function toDate(s) {
  return new Date(/Z$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
}

function todayRiga() {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Riga', day: '2-digit', month: '2-digit', year: 'numeric' })
    .formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  return `${g('day')}.${g('month')}.${g('year')}`;
}

function fmtRiga(d) {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Riga', weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(d);
}

async function post(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': 'Mozilla/5.0 (neiro-watch; personal use)',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const bookingUrl = code =>
  `${BASE}/lv/Booking/AvailableTimeSlots?InstitutionCode=${encodeURIComponent(code)}&ServiceCode=${SERVICE}&Hierarchy=institution.service`;

async function findSlots() {
  const { list = [] } = await post('/lv/Booking/ListInstitutions', { ServiceCode: SERVICE });

  // Убираем агрегаты «visas filiāles», если их филиалы есть в списке отдельно
  const parents = new Set(list.map(i => i.parentSourceIdentifier).filter(Boolean));
  const candidates = list.filter(i =>
    !parents.has(i.institutionCode) &&
    inArea(i) &&
    (i.nearestTimeSlots || []).some(s => s.type === GOV)
  );

  const slots = [];
  for (const inst of candidates) {
    const fallbackDate = toDate(inst.nearestTimeSlots.find(s => s.type === GOV).date);
    let doctors = [];
    try {
      const d = await post('/lv/Booking/ListSpecialistCalendars', {
        InstitutionCode: inst.institutionCode, ServiceCode: SERVICE, ServiceType: null, DateFrom: todayRiga(),
      });
      doctors = [...(d.selectedSpecialists || []), ...(d.otherSpecialists || [])]
        .filter(s => s.nextAvailability?.[GOV]?.dateFrom)
        .map(s => ({
          doctor: s.displayName,
          clinic: s.institutionDisplayName || inst.displayName,
          address: s.institutionAddress || inst.address,
          date: toDate(s.nextAvailability[GOV].dateFrom),
        }));
    } catch (e) {
      console.error(`Врачи для ${inst.displayName} не получены: ${e.message}`);
    }
    if (!doctors.length) doctors = [{ doctor: '', clinic: inst.displayName, address: inst.address, date: fallbackDate }];
    for (const d of doctors) slots.push({ ...d, url: bookingUrl(inst.institutionCode) });
  }

  // Дубли (один врач в нескольких записях) и фильтр по MAX_DATE
  const uniq = new Map();
  for (const s of slots) {
    if (MAX_DATE && s.date > MAX_DATE) continue;
    const id = `${norm(s.doctor || s.clinic)}|${s.date.toISOString()}`;
    if (!uniq.has(id)) uniq.set(id, { ...s, id });
  }
  return [...uniq.values()].sort((a, b) => a.date - b.date);
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { seen: [] }; }
}
function saveState(st) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
}

async function notifyTelegram(text) {
  const { TELEGRAM_TOKEN: t, TELEGRAM_CHAT_ID: c } = process.env;
  if (!t || !c) return false;
  const r = await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: c, text, disable_web_page_preview: true }),
  });
  if (!r.ok) console.error('Telegram error', r.status, await r.text());
  return r.ok;
}

function notifyMac(title, body) {
  if (os.platform() !== 'darwin') return;
  const esc = s => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFile('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(title)}" sound name "Glass"`]);
}

async function main() {
  const slots = await findSlots();
  const st = loadState();
  const seen = new Set(st.seen);
  const fresh = slots.filter(s => !seen.has(s.id));

  console.log(new Date().toISOString(), `госоплачиваемых в Риге и окрестностях до ${MAX_DATE ? MAX_DATE.toISOString().slice(0,10) : '∞'}: ${slots.length}, новых: ${fresh.length}`);

  if (!st.lastCheck && !fresh.length) {
    await notifyTelegram(`🧠 Бот запущен и работает. Пока госоплачиваемого времени к неврологу до ${fmtRiga(MAX_DATE || new Date()).split(',').slice(0,2).join(',')} нет — напишу, как только появится.`);
  }

  if (fresh.length) {
    const lines = fresh.map(s =>
      `• ${fmtRiga(s.date)}${s.doctor ? ' — ' + s.doctor : ''}\n  ${s.clinic}${s.address ? ', ' + s.address : ''}\n  ${s.url}`);
    const head = st.lastCheck ? '🧠 Новое госоплачиваемое время к неврологу!' : '🧠 Бот запущен. Госоплачиваемое время в ближайшие недели:';
    const text = `${head}\n\n${lines.join('\n\n')}`;
    const sent = await notifyTelegram(text.slice(0, 4000));
    notifyMac('Невролог: появилось время', `${fmtRiga(fresh[0].date)} — ${fresh[0].clinic}`);
    if (!sent) console.log(text);
  }

  // Храним только актуальные: если время пропало и снова появилось — придёт повторно
  st.seen = slots.map(s => s.id);
  st.lastCheck = new Date().toISOString();
  saveState(st);
}

main().catch(e => {
  console.error('Ошибка проверки:', e.message);
  process.exitCode = 1;
});
