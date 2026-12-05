/**
 * Прогін закріплення графіка на справжніх даних ДТЕК, з підробленими
 * Telegram і Redis. Показує, що бот робитиме в чаті протягом доби.
 *
 *   node scripts/preview-schedule.mjs
 *
 * З PREVIEW_PHOTOS=<тека> кожна надіслана картинка зберігається туди.
 *
 * Потрібен інтернет: графік береться з того самого дзеркала, що й у бота.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.UPSTASH_REDIS_REST_URL = 'https://fake.upstash.io';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
process.env.BOT_TOKEN = '1:fake';

const realFetch = globalThis.fetch;
const store = new Map();
// Закріплений давно і забутий ботом — як той, що висів з 6 листопада.
const chat = [{ id: 50, text: '<b>Графік відключень, група 4.1</b>\nзабутий' }];
let pins = [50];
let nextId = 100;
let actions = 0;
let failEdit = null;

// Картинки складаються сюди, щоб їх можна було відкрити й подивитись.
const PHOTOS = process.env.PREVIEW_PHOTOS ?? null;
let photoCount = 0;
function savePhoto(id, png) {
  if (!PHOTOS) return '';
  photoCount += 1;
  const name = `${String(photoCount).padStart(2, '0')}-${clock.replace(':', '')}-#${id}.png`;
  writeFileSync(join(PHOTOS, name), png);
  return `→ ${name}`;
}

// Звичайні виклики — JSON, з картинкою — multipart.
async function readBody(body) {
  if (!(body instanceof FormData)) return JSON.parse(body);
  const out = {};
  for (const [key, value] of body) {
    out[key] = typeof value === 'string' ? value : Buffer.from(await value.arrayBuffer());
  }
  return out;
}

globalThis.fetch = async (url, init) => {
  const target = String(url);

  if (target.includes('api.telegram.org')) {
    actions += 1;
    const method = target.split('/').pop();
    const body = await readBody(init.body);
    let result = true;
    if (method === 'sendMessage' || method === 'sendPhoto') {
      result = { message_id: nextId++ };
      const text = body.text ?? body.caption;
      chat.push({ id: result.message_id, text });
      const sound = body.disable_notification ? ' беззвучно' : '';
      const photo = body.photo ? ` з картинкою ${savePhoto(result.message_id, body.photo)}` : '';
      log(`надіслано${sound} #${result.message_id}${photo}` + (/^[⏰🚨✅🔄📅]/u.test(plain(text)) ? ': ' + plain(text).split('\n')[0] : ''));
    } else if (method === 'pinChatMessage') {
      pins.push(body.message_id);
      log(`закріплено #${body.message_id}`);
    } else if (method === 'unpinChatMessage') {
      pins = pins.filter((id) => id !== body.message_id);
      log(`відкріплено #${body.message_id}`);
    } else if (method === 'deleteMessage') log(`видалено #${body.message_id}`);
    else if (method === 'getChat') {
      // Як і справжній Telegram: лише найсвіжіше закріплення.
      const top = chat.find((m) => m.id === pins.at(-1));
      result = top ? { id: body.chat_id, pinned_message: { message_id: top.id, caption: plain(top.text) } } : { id: body.chat_id };
    }
    else if (method === 'editMessageMedia' || method === 'editMessageCaption') {
      const id = Number(body.message_id);
      const caption = method === 'editMessageMedia' ? JSON.parse(body.media).caption : body.caption;
      if (failEdit) log(`не вдалось переписати #${id}`);
      if (failEdit === 'network') throw new TypeError('fetch failed');
      if (failEdit === 'gone') {
        return { ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }) };
      }
      const message = chat.find((m) => m.id === id);
      if (message) message.text = caption;
      if (body.photo) log(`тихо замінено картинку #${id} ${savePhoto(id, body.photo)}`);
      else log(`тихо переписано підпис #${id}`);
    } else if (method === 'editMessageText') {
      // Збої Telegram: мережа обірвалась або допис видалили руками.
      if (failEdit === 'network') {
        log(`не вдалось переписати #${body.message_id}: мережа`);
        throw new TypeError('fetch failed');
      }
      if (failEdit === 'gone') {
        log(`не вдалось переписати #${body.message_id}: допису нема`);
        return { ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }) };
      }
      log(`тихо переписано #${body.message_id}`);
      const message = chat.find((m) => m.id === body.message_id);
      if (message) message.text = body.text;
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  }

  if (target.includes('upstash.io')) {
    const [cmd, key, value] = JSON.parse(init.body);
    const result = cmd === 'set' ? (store.set(key, value), 'OK') : store.get(key) ?? null;
    return { ok: true, json: async () => ({ result }) };
  }

  // Доба починається з одним днем у даних: графік на завтра «публікуємо»
  // самі о 20:00, навіть якщо ДТЕК уже встиг опублікувати справжній.
  if (target.endsWith('/kyiv.json')) {
    const data = await (await realFetch(url, init)).json();
    const [first] = Object.keys(data.fact.data);
    data.fact.data = { [first]: data.fact.data[first] };
    // Режим екстрених у сценарії задає «Yasno» нижче, а не сьогоднішнє
    // оголошення ДТЕК, яке могло б перекрити його на весь прогін.
    data.attention = null;
    return { ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) };
  }

  return realFetch(url, init);
};

const { runSchedules } = await import('../lib/schedule-runner.js');
const { kyivLocalToMs, absoluteIntervals } = await import('../lib/schedule.js');
const { deviceKey } = await import('../lib/points.js');

const plain = (html) => html.replace(/<\/?(b|i)>/g, '');
const lastSchedule = () => chat.filter((m) => m.text.startsWith('<b>Графік')).at(-1).text;
let clock = '';
const log = (line) => console.log(`  ${clock}  ${line}`);

const world = {
  chats: [{ id: -1001, devices: [], schedule: { region: 'kyiv', group: '4.1', address: 'вул. Олеся Олександра, 2А' } }],
  status: { devices: {}, summaries: {}, schedules: {} },
  schedules: {},
};

async function step(label, now) {
  clock = new Date(now).toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' });
  console.log(`\n\x1b[2m── ${label}\x1b[0m`);
  const before = actions;
  await runSchedules(world, now);
  if (actions === before) log('нічого не робить');
}

const today = Number(Object.keys(JSON.parse(await (await realFetch(
  'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv.json'
)).text()).fact.data)[0]) * 1000;
const at = (h, m = 0) => kyivLocalToMs(today, h * 60 + m);

await step('16:00, адресу щойно вказали', at(16, 0));
console.log('\n' + plain(lastSchedule()).replace(/^/gm, '  │ '));

await step('16:10, наступна перевірка', at(16, 10));

// Найближче справжнє відключення з живих даних — під нього й попередження.
const upcoming = absoluteIntervals(world.schedules.kyiv.days, '4.1').find((i) => i.start > at(16, 10) && i.start < at(19, 0));
if (upcoming) {
  await step('за 25 хвилин до відключення', upcoming.start - 25 * 60000);
  await step('хвилиною пізніше, попередження вже було', upcoming.start - 24 * 60000);
}

// Далі дані підставляємо самі. Бот при кожному оновленні замінює об'єкт
// графіка новим, тому звертаємось до нього щоразу заново, а мітки часу
// ставимо свіжими, щоб бот не пішов по справжні дані й не затер підставлене.
const live = () => world.schedules.kyiv;
const freeze = (time, status) => {
  live().fetchedAt = time;
  live().status = { fetchedAt: time, groups: { '4.1': status } };
};

// ДТЕК змінює години на сьогодні, за 5 хвилин виправляє себе ще раз,
// потім повертає як було, а за пів години змінює знову.
const todayDay = () => live().days.find((day) => day.start === today);
const original = todayDay().groups['4.1'];
const lastChange = () => chat.filter((m) => /^<b>[🔄📅]/u.test(m.text)).at(-1).text;
const showChange = () => console.log('\n' + plain(lastChange()).replace(/^/gm, '  │ '));

todayDay().groups['4.1'] = 'y'.repeat(19) + 'nnn' + 'yy';
freeze(at(19, 0), 'ScheduleApplies');
await step('19:00, ДТЕК змінив години на сьогодні', at(19, 0));
showChange();

todayDay().groups['4.1'] = 'y'.repeat(19) + 'nnnn' + 'y';
freeze(at(19, 5), 'ScheduleApplies');
await step('19:05, і за 5 хвилин виправив себе', at(19, 5));
showChange();

todayDay().groups['4.1'] = original;
freeze(at(19, 10), 'ScheduleApplies');
await step('19:10, повернув як було', at(19, 10));
showChange();

todayDay().groups['4.1'] = 'y'.repeat(20) + 'nnnn';
freeze(at(19, 40), 'ScheduleApplies');
await step('19:40, нова зміна — вже окремим дописом', at(19, 40));
showChange();

// Telegram на хвилину недоступний якраз тоді, коли ДТЕК знову змінив години.
failEdit = 'network';
todayDay().groups['4.1'] = 'y'.repeat(21) + 'nnn';
freeze(at(19, 45), 'ScheduleApplies');
await step('19:45, збій мережі — нового закріпленого не має бути', at(19, 45));

failEdit = null;
freeze(at(19, 46), 'ScheduleApplies');
await step('19:46, мережа ожила — переписуємо ті самі дописи', at(19, 46));
showChange();

failEdit = 'gone';
freeze(at(19, 50), 'ScheduleApplies');
await step('19:50, закріплене видалили руками', at(19, 50));

failEdit = null;
freeze(at(19, 51), 'ScheduleApplies');
await step('19:51, новий закріплений замість видаленого', at(19, 51));

// ДТЕК публікує графік на завтра: дописуємо день, як це зробило б дзеркало.
live().days.push({
  date: new Date(today + 36 * 3600 * 1000).toISOString().slice(0, 10),
  start: today + 24 * 3600 * 1000,
  groups: { '4.1': 'yyyyyyyynnnyyyyyyyyyyyyy' },
});
freeze(at(20, 0), 'EmergencyShutdowns');
await step('20:00, з\'явився графік на завтра — новий закріплений замість «Опубліковано»', at(20, 0));
console.log('\n' + plain(lastSchedule()).replace(/^/gm, '  │ '));

// ДТЕК виправляє щойно опублікований графік: у закріпленому видно, окремого
// «Було / Стало» не треба. А правка за пів години — уже окремим дописом.
const tomorrowDay = () => live().days.find((day) => day.start === today + 24 * 3600 * 1000);
tomorrowDay().groups['4.1'] = 'yyyyyyyynnnnyyyyyyyyyyyy';
freeze(at(20, 5), 'EmergencyShutdowns');
await step('20:05, ДТЕК виправив щойно опублікований — лише тихо переписати', at(20, 5));

// Датчик у чаті показує, що світла вже нема (графік не виконали), — тоді
// «через 30 хв вимкнуть» о 20:30 не надсилається.
const sensor = { host: '10.0.0.1', port: 4700, name: 'Дім' };
world.chats[0].devices = [sensor];
world.status.devices[deviceKey(world.chats[0].id, sensor)] = { status: 'down' };

tomorrowDay().groups['4.1'] = 'yyyyyyyyynnnyyyyyyyyyyyy';
freeze(at(20, 30), 'EmergencyShutdowns');
await step('20:30, ще одна правка — «Було / Стало»; світла й так нема — без «через 30 хв»', at(20, 30));
showChange();
world.chats[0].devices = [];

freeze(at(22, 0), 'ScheduleApplies');
await step('22:00, Yasno: екстрені відключення скасовано', at(22, 0));

freeze(at(23, 0), 'EmergencyShutdowns');
await step('23:00, Yasno: екстрені відключення знову', at(23, 0));

freeze(at(23, 45), 'EmergencyShutdowns');
await step('23:45, той самий допис тихо стає «на завтра»', at(23, 45));
console.log('\n' + plain(lastSchedule()).replace(/^/gm, '  │ '));

freeze(at(23, 50), 'EmergencyShutdowns');
await step('23:50, нічого нового', at(23, 50));

freeze(at(24, 1), 'EmergencyShutdowns');
await step('00:01, настала північ', at(24, 1));

world.chats[0].schedule = null;
await step('людина написала /schedule off', at(24, 5));

console.log('');
