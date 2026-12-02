import { escapeHtml } from './telegram.js';
import { humanDuration, kyivNow, kyivTime } from './format.js';

/**
 * Чиста логіка графіків відключень: жодної мережі, жодного сховища.
 *
 * Графік ДТЕК — це 24 клітинки на добу для кожної групи, кожна з яких
 * каже, що буде протягом години: світло є, немає, немає першу чи другу
 * половину, і те саме з приміткою «можливо». Тут ці клітинки
 * перетворюються на проміжки «з — до», які людина читає з першого погляду.
 */

// Однією літерою на годину: доба групи вміщується в рядок із 24 символів,
// і в Redis лягають усі 60 груп разом на кілька кілобайт.
const ENCODE = {
  yes: 'y',
  no: 'n',
  first: 'f',
  second: 's',
  maybe: 'm',
  mfirst: 'F',
  msecond: 'S',
};

/**
 * Що відбувається в кожній половині години: null — світло є,
 * 'off' — точно немає, 'maybe' — можливо немає.
 * Невідоме значення трактуємо як «можливо»: краще попередити зайвий раз,
 * ніж пообіцяти світло, про яке ми нічого не знаємо.
 */
const HALVES = {
  y: [null, null],
  n: ['off', 'off'],
  f: ['off', null],
  s: [null, 'off'],
  m: ['maybe', 'maybe'],
  F: ['maybe', null],
  S: [null, 'maybe'],
};

export function encodeDay(hours) {
  let out = '';
  for (let hour = 1; hour <= 24; hour += 1) {
    out += ENCODE[hours?.[String(hour)]] ?? '?';
  }
  return out;
}

/**
 * «f················nnnf···» → [{from: 0, to: 30, kind: 'off'}, {from: 1020, to: 1230, ...}]
 * Хвилини від початку доби за Києвом. Сусідні однакові половини злипаються,
 * тож 17:00–18:00, 18:00–19:00 і 19:00–20:00 стають одним 17:00–20:00.
 */
export function dayIntervals(code) {
  const cells = [];
  for (const letter of code ?? '') cells.push(...(HALVES[letter] ?? ['maybe', 'maybe']));

  const intervals = [];
  for (let index = 0; index < cells.length; index += 1) {
    const kind = cells[index];
    if (!kind) continue;
    const last = intervals.at(-1);
    if (last && last.kind === kind && last.to === index * 30) {
      last.to = (index + 1) * 30;
    } else {
      intervals.push({ from: index * 30, to: (index + 1) * 30, kind });
    }
  }
  return intervals;
}

/** 1020 → «17:00», 1440 → «24:00». */
export function formatMinutes(minutes) {
  const hours = Math.floor(minutes / 60);
  return `${String(hours).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Зсув Києва від UTC у хвилинах на конкретний момент: 120 узимку, 180 улітку. */
export function kyivOffsetMinutes(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Kyiv',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((part) => part.type === type).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

/**
 * Київський час «стільки-то хвилин після півночі» → мітка часу.
 *
 * Просто додати хвилини до півночі не можна: двічі на рік доба триває 23
 * чи 25 годин, і всі проміжки після переведення годинника з'їхали б на
 * годину. Тому поправляємо на різницю зсувів між північчю і цим моментом.
 */
export function kyivLocalToMs(dayStartMs, minutes) {
  const naive = dayStartMs + minutes * 60000;
  const shift = kyivOffsetMinutes(naive) - kyivOffsetMinutes(dayStartMs);
  return naive - shift * 60000;
}

/**
 * Усі проміжки групи на всіх відомих днях — уже в абсолютному часі.
 *
 * Проміжки, що стикуються через північ, склеюються в один: 22:00–24:00
 * сьогодні й 00:00–03:00 завтра — це одне відключення 22:00–03:00, а не
 * два. Інакше бот попереджав би «через 28 хв вимкнуть світло» о 23:31,
 * коли світла й так нема з 22:00.
 */
export function absoluteIntervals(days, group, kind = 'off') {
  const all = [];
  for (const day of days ?? []) {
    const code = day.groups?.[group];
    if (!code) continue;
    for (const interval of dayIntervals(code)) {
      if (interval.kind !== kind) continue;
      all.push({
        start: kyivLocalToMs(day.start, interval.from),
        end: kyivLocalToMs(day.start, interval.to),
      });
    }
  }

  all.sort((a, b) => a.start - b.start);
  const out = [];
  for (const interval of all) {
    const last = out.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else out.push(interval);
  }
  return out;
}

/** Скільки секунд проміжку [from, to] припало на заплановані відключення. */
export function overlapSeconds(fromMs, toMs, intervals) {
  if (!(toMs > fromMs)) return 0;
  let total = 0;
  for (const { start, end } of intervals ?? []) {
    const overlap = Math.min(toMs, end) - Math.max(fromMs, start);
    if (overlap > 0) total += overlap;
  }
  return Math.round(total / 1000);
}

const MONTHS = [
  'січня', 'лютого', 'березня', 'квітня', 'травня', 'червня',
  'липня', 'серпня', 'вересня', 'жовтня', 'листопада', 'грудня',
];

function humanDate(dateKey) {
  const [, month, day] = dateKey.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]}`;
}

/**
 * Які дні показувати в закріпленому: сьогодні й завтра за Києвом.
 * '-' означає, що графік на цей день ще не опублікований.
 */
export function scheduleSnapshot(cache, group, now = Date.now()) {
  const today = kyivNow(new Date(now)).date;
  const tomorrow = kyivNow(new Date(now + 26 * 3600 * 1000)).date === today
    ? kyivNow(new Date(now + 30 * 3600 * 1000)).date
    : kyivNow(new Date(now + 24 * 3600 * 1000)).date;

  const byDate = new Map((cache?.days ?? []).map((day) => [day.date, day]));
  const days = {};
  for (const date of [today, tomorrow]) {
    days[date] = byDate.get(date)?.groups?.[group] ?? '-';
  }

  // З 23:45 до півночі закріплене показує вже завтрашній день.
  const { hour, minute } = kyivNow(new Date(now));
  const phase = hour * 60 + minute >= EVENING_POST_MINUTES ? 'evening' : 'day';

  return { today, tomorrow, days, phase };
}

/** Коли надсилати графік на завтра: 23:45 за Києвом. */
export const EVENING_POST_MINUTES = 23 * 60 + 45;

/** Чи дані дзеркала не оновлювались підозріло довго. */
export function staleHours(cache, now = Date.now()) {
  const updated = Date.parse(cache?.lastUpdated ?? '');
  if (!Number.isFinite(updated)) return null;
  const hours = (now - updated) / 3600000;
  return hours >= 6 ? Math.floor(hours) : 0;
}

/** Відключення дня, які ще не скінчились до моменту fromMinute. */
function remainingIntervals(code, fromMinute) {
  return dayIntervals(code).filter((interval) => interval.to > fromMinute);
}

/**
 * Що зараз і що далі — одним рядком під проміжками сьогоднішнього дня.
 *
 * Сума всіх відключень дня тут не годиться: «ще без світла 4 години 49
 * хвилин» читається як «світла не буде ще стільки», хоча це два різні
 * відключення з перервою. Людину цікавить, коли увімкнуть зараз або коли
 * вимкнуть наступного разу.
 *
 * nextCode — графік на завтра: відключення до 24:00 може тривати й після
 * півночі, і тоді світло повернуть не о 24:00.
 */
function renderNow(intervals, nowMinute, nextCode) {
  const current = intervals.find(({ from, to }) => from <= nowMinute && nowMinute < to);

  if (current?.kind === 'off') {
    let end = current.to;
    if (end === 24 * 60 && nextCode && nextCode !== '-') {
      const first = dayIntervals(nextCode)[0];
      if (first?.from === 0 && first.kind === 'off') end += first.to;
    }
    const at = formatMinutes(end > 24 * 60 ? end - 24 * 60 : end);
    return `🔌 Зараз світла немає, за графіком увімкнуть о ${at} (через ${humanDuration((end - nowMinute) * 60)})`;
  }
  if (current?.kind === 'maybe') {
    return `◌ Зараз можливе відключення, до ${formatMinutes(current.to)}`;
  }

  const upcoming = intervals.filter(({ from }) => from > nowMinute);
  const next = upcoming.find(({ kind }) => kind === 'off') ?? upcoming[0];
  if (!next) return null;
  const what = next.kind === 'off' ? 'Наступне відключення' : 'Наступне можливе відключення';
  return `💡 ${what} о ${formatMinutes(next.from)} (через ${humanDuration((next.from - nowMinute) * 60)})`;
}

/**
 * Один день графіка. nowMinute — лише для сьогоднішнього дня: відключення,
 * що вже минули, не показуються, а під проміжками з'являється рядок «що
 * зараз». Увечері графік на «сьогодні» з годинами, які давно пройшли,
 * нікому не потрібен.
 */
function renderDay(label, code, nowMinute = null, nextCode = null) {
  const fromMinute = nowMinute ?? 0;
  const lines = [`<b>${label}</b>`];

  if (code === '-') {
    lines.push('Графік ще не опублікований');
    return lines.join('\n');
  }

  const all = dayIntervals(code);
  const intervals = remainingIntervals(code, fromMinute);
  const definite = intervals.filter((interval) => interval.kind === 'off');
  const possible = intervals.filter((interval) => interval.kind === 'maybe');

  if (all.length === 0) {
    lines.push('⚡ Відключень не заплановано');
    return lines.join('\n');
  }
  if (intervals.length === 0) {
    lines.push('⚡ Більше відключень сьогодні не заплановано');
    return lines.join('\n');
  }

  for (const { from, to } of definite) lines.push(`⚫ ${formatMinutes(from)}–${formatMinutes(to)}`);
  for (const { from, to } of possible) lines.push(`◌ ${formatMinutes(from)}–${formatMinutes(to)} можливо`);

  if (nowMinute != null) {
    const now = renderNow(intervals, nowMinute, nextCode);
    if (now) lines.push(now);
  }

  return lines.join('\n');
}

/**
 * Текст закріпленого повідомлення.
 *
 * Дати пишуться словами, а «сьогодні/завтра» — лише підписом: так видно,
 * що опівночі змінився саме день, а не години відключень, і новий допис
 * може прийти без звуку (див. classifyChange).
 */
export function renderSchedule({ group, address, snapshot, cache, emergency = false, now = Date.now() }) {
  const evening = snapshot.phase === 'evening';

  // Заголовок завжди починається з «Графік відключень»: за цими словами
  // вебхук упізнає службовий рядок про закріплення й прибирає його.
  const title = evening ? 'Графік відключень на завтра' : 'Графік відключень';
  const parts = [`<b>${title}, група ${escapeHtml(group)}</b>`];
  if (address) parts[0] += `\n${escapeHtml(address)}`;
  parts[0] += '\n📌 Допис оновлюється сам — тут завжди актуальний графік';

  // Одразу під заголовком: у такий день години нижче мало що гарантують,
  // і людина має це побачити раніше за самі години.
  if (emergency) {
    parts.push('🚨 Зараз діють екстрені відключення, графік може не виконуватись');
  }

  const tomorrow = snapshot.days[snapshot.tomorrow];
  if (evening) {
    // З 23:45 сьогоднішній день уже прожитий, лишається лише завтрашній.
    // Тут «ще не опублікований» доречний: о такій порі його вже чекають.
    parts.push(renderDay(`Завтра, ${humanDate(snapshot.tomorrow)}`, tomorrow));
  } else {
    const todayCode = snapshot.days[snapshot.today];
    const { hour, minute } = kyivNow(new Date(now));
    const nowMinute = hour * 60 + minute;

    // Сьогодні — лише те, що ще попереду. Якщо попереду нічого, а графік
    // на завтра вже є, сьогоднішній день не показуємо зовсім: увечері,
    // коли ДТЕК публікує завтрашній графік, саме він і цікавий.
    const todayDone =
      todayCode !== '-' && remainingIntervals(todayCode, nowMinute).length === 0;
    if (!(todayDone && tomorrow !== '-')) {
      parts.push(renderDay(`Сьогодні, ${humanDate(snapshot.today)}`, todayCode, nowMinute, tomorrow));
    }

    // Завтрашній день — лише коли графік на нього вже є. ДТЕК публікує його
    // ввечері, і рядок «ще не опублікований» з самого ранку лише заважав.
    if (tomorrow !== '-') parts.push(renderDay(`Завтра, ${humanDate(snapshot.tomorrow)}`, tomorrow));
  }

  const footer = [];
  if (cache?.dtekUpdate) footer.push(`<i>Дані ДТЕК на ${escapeHtml(cache.dtekUpdate)}</i>`);
  const stale = staleHours(cache, now);
  if (stale) {
    footer.push(`⚠️ Джерело не оновлювалось ${humanDuration(stale * 3600)}, графік може бути застарілим`);
  }
  if (footer.length) parts.push(footer.join('\n'));

  return parts.join('\n\n');
}

/**
 * Що робити з закріпленим повідомленням:
 *   'new'  — новий допис зі звуком;
 *   'edit' — тихо переписати наявний;
 *   'none' — нічого не змінилось.
 *
 * Новий допис — коли ДТЕК опублікував графік на новий день: зазвичай
 * увечері на завтра, інколи вже зранку на сьогодні. Це і є новина, з якою
 * варто дзенькнути. Решта — тихо на місці: зміни годин (про них пише
 * окремий допис, див. scheduleChanges), 23:45, коли допис стає «на
 * завтра», і північ, коли «Завтра» стає «Сьогодні».
 */
export function classifyChange(previous, next) {
  if (!previous?.messageId) return 'new';
  if (previous.group !== next.group) return 'new';
  // Текстовий допис на картинку не переписати — лише новим.
  if (Boolean(previous.photo) !== Boolean(next.photo)) return 'new';
  if (publishedDays(previous, next).length) return 'new';
  return previous.text === next.text && previous.imageKey === next.imageKey ? 'none' : 'edit';
}

/**
 * Дні, графік на які щойно з'явився. День, якого ми ще не показували, —
 * як неопублікований: північ сама по собі не новина, а от уже готовий
 * графік на новий день — новина.
 */
export function publishedDays(previous, next) {
  if (!previous?.days || previous.group !== next.group) return [];
  return Object.entries(next.days)
    .filter(([date, after]) => after !== '-' && (previous.days[date] ?? '-') === '-')
    .map(([date]) => date);
}

/**
 * Які вже опубліковані дні змінились з минулого разу: [{ date, before, after }].
 *
 * Не рахуються: перший показ (порівнювати нема з чим), зміна групи
 * (це інший графік, а не зміна цього), публікація (про неї — новий
 * закріплений, див. classifyChange), зникнення дня з даних (збій
 * дзеркала, а не рішення ДТЕК) і сьогоднішній день після 23:45 — його
 * вже прожито.
 */
export function scheduleChanges(previous, next, snapshot) {
  if (!previous?.days || previous.group !== next.group) return [];

  const changes = [];
  for (const [date, after] of Object.entries(next.days)) {
    const before = previous.days[date] ?? '-';
    if (after === before || after === '-' || before === '-') continue;
    if (snapshot.phase === 'evening' && date === snapshot.today) continue;
    changes.push({ date, before, after });
  }
  return changes;
}

/** Увесь день проміжками — для дописів про зміни, де «Було» і «Стало» мають бути порівнянні. */
function renderIntervals(code) {
  const intervals = dayIntervals(code);
  if (intervals.length === 0) return '⚡ Відключень не заплановано';

  const lines = [];
  const definite = intervals.filter((interval) => interval.kind === 'off');
  const possible = intervals.filter((interval) => interval.kind === 'maybe');
  for (const { from, to } of definite) lines.push(`⚫ ${formatMinutes(from)}–${formatMinutes(to)}`);
  for (const { from, to } of possible) lines.push(`◌ ${formatMinutes(from)}–${formatMinutes(to)} можливо`);

  const minutes = (list) => list.reduce((sum, { from, to }) => sum + to - from, 0);
  if (definite.length) lines.push(`Без світла ${humanDuration(minutes(definite) * 60)}`);
  if (possible.length) lines.push(`Можливо ще ${humanDuration(minutes(possible) * 60)}`);
  return lines.join('\n');
}

/**
 * Окремий допис про зміну графіка.
 *
 * before — графік до першої зі злитих змін, after — останній. Якщо за
 * кілька хвилин ДТЕК повернув усе як було, допис каже про скасування.
 * when — «сьогодні» або «завтра».
 */
export function renderScheduleChange({ group, date, when, before, after }) {
  const day = `${when}, ${humanDate(date)}`;
  const head = `<b>🔄 Зміни в графіку відключень на ${day}</b>\nГрупа ${escapeHtml(group)}`;
  if (before === after) return `${head}\n\n↩️ Зміну скасовано, діє попередній графік`;
  return `${head}\n\n<b>Було:</b>\n${renderIntervals(before)}\n\n<b>Стало:</b>\n${renderIntervals(after)}`;
}

/**
 * Звідки щойно зникло світло — для рядка під «Електропостачання зникло».
 *
 *   { kind: 'emergency' }               — діють екстрені, час повернення невідомий;
 *   { kind: 'scheduled', until }        — за графіком, світло мають повернути тоді-то;
 *   { kind: 'maybe', until }            — графік обіцяв «можливе» відключення;
 *   { kind: 'unscheduled' }             — поза графіком;
 *   null                                — даних нема, нічого не стверджуємо.
 *
 * ДТЕК іноді вимикає на кілька хвилин раніше за графік, тож відключення,
 * що почалось у межах toleranceMs до запланованого, теж рахується
 * плановим, а не аварією.
 */
export function classifyOutage({ off, maybe, emergency, now, toleranceMs = 10 * 60000 }) {
  if (emergency) return { kind: 'emergency' };
  if (!off && !maybe) return null;

  const covering = (list) =>
    (list ?? []).find(({ start, end }) => start - toleranceMs <= now && now < end);

  // Кінець — з урахуванням проміжків, що йдуть впритул один за одним,
  // наприклад 22:00–24:00 і 00:00–02:00 наступного дня.
  const extend = (list, until) => {
    let end = until;
    for (let changed = true; changed; ) {
      changed = false;
      for (const interval of list ?? []) {
        if (interval.start <= end && interval.end > end) {
          end = interval.end;
          changed = true;
        }
      }
    }
    return end;
  };

  const definite = covering(off);
  if (definite) return { kind: 'scheduled', until: extend(off, definite.end) };

  const possible = covering(maybe);
  if (possible) return { kind: 'maybe', until: extend(maybe, possible.end) };

  return { kind: 'unscheduled' };
}

export const EMERGENCY = 'EmergencyShutdowns';

/**
 * Що сталось із режимом екстрених відключень між двома перевірками:
 *   'active'  — уперше бачимо цей чат, а екстрені вже тривають;
 *   'started' — почались;
 *   'ended'   — скінчились;
 *   null      — нічого нового.
 *
 * Кінцем вважається будь-який інший статус, а не якесь одне очікуване
 * слово: як Yasno позначає звичайний режим, ми ще не бачили, і бот не має
 * пропустити скасування лише через те, що слово виявилось іншим.
 */
export function emergencyEvent(previous, current) {
  // Немає даних (Yasno не відповів, групи нема) — нічого не вирішуємо,
  // інакше збій мережі виглядав би як скасування екстрених відключень.
  if (current == null) return null;

  const isNow = current === EMERGENCY;
  if (previous == null) return isNow ? 'active' : null;

  const wasBefore = previous === EMERGENCY;
  if (!wasBefore && isNow) return 'started';
  if (wasBefore && !isNow) return 'ended';
  return null;
}

/**
 * todayCode і fromMinute — лише для 'ended': щоб одразу було видно, за
 * яким графіком тепер вимикатимуть, без походу в закріплене. Без них
 * (графік застарів чи ще не опублікований) — лише сам факт скасування.
 *
 * attention — лише для 'started': загальне оголошення ДТЕК по місту, що
 * пояснює причину. Цитатою під повідомленням, як ДТЕК його написав.
 */
export function renderEmergency(event, placeIn, todayCode = null, fromMinute = 0, attention = null) {
  if (event === 'started') {
    const text = `🚨 У ${placeIn} почались екстрені відключення\nГрафіки зараз не діють, світло можуть вимкнути будь-коли`;
    return attention ? `${text}\n\n<blockquote>ДТЕК: ${escapeHtml(attention)}</blockquote>` : text;
  }
  if (event === 'active') {
    return `🚨 У ${placeIn} зараз діють екстрені відключення\nГрафіки не діють, світло можуть вимкнути будь-коли`;
  }
  if (event === 'ended') {
    const text = '✅ Екстрені відключення скасовано\nВідключення відбуваються за графіком';
    if (!todayCode || todayCode === '-') return text;

    // Відключення, що вже триває, показуємо цілим, як і в закріпленому:
    // «14:00–22:00» о 19:16 читається як «світла нема до 22:00».
    const intervals = remainingIntervals(todayCode, fromMinute);
    if (intervals.length === 0) return `${text}\n\n⚡ Сьогодні за графіком більше відключень немає`;

    const lines = [
      ...intervals.filter(({ kind }) => kind === 'off').map(({ from, to }) => `⚫ ${formatMinutes(from)}–${formatMinutes(to)}`),
      ...intervals.filter(({ kind }) => kind === 'maybe').map(({ from, to }) => `◌ ${formatMinutes(from)}–${formatMinutes(to)} можливо`),
    ];
    return `${text}\n\n<b>Далі сьогодні:</b>\n${lines.join('\n')}`;
  }
  return null;
}

/**
 * Початки відключень, про які пора попередити: від зараз до leadMs уперед,
 * і про які ще не попереджали.
 */
export function dueWarnings(intervals, warned, now, leadMs = 30 * 60000) {
  const seen = new Set(warned ?? []);
  return (intervals ?? []).filter(
    ({ start }) => start > now && start - now <= leadMs && !seen.has(String(start))
  );
}

/**
 * Чи оголошення ДТЕК каже, що зараз аварійні чи екстрені відключення.
 * ДТЕК пише його людям, а не ботам, тож упізнаємо за словами:
 * «аварійні/екстрені відключення» або «графіки не діють».
 */
export function attentionMeansEmergency(text) {
  if (!text) return false;
  return /(аварійн|екстрен)\S*\s+відключ|графік\S*\s+не\s+ді[ює]/i.test(text);
}

/**
 * «⏰ Через 30 хв…». Бот запускається раз на хвилину, а графіки
 * перевіряє наприкінці запуску, тож момент «рівно за 30 хвилин» він
 * ловить на хвилину-дві раніше чи пізніше. Писати через це «через 28 хв»
 * — зайва точність, яка лише збиває: обіцяли «за пів години», так і
 * пишемо. Точний час відключення однаково стоїть поруч.
 */
export function renderWarning(start, end, now) {
  const exact = Math.max(1, Math.round((start - now) / 60000));
  const minutes = Math.abs(exact - 30) <= 3 ? 30 : exact;
  return (
    `⏰ Через ${minutes} хв, о ${kyivTime(start)}, за графіком вимкнуть світло\n` +
    `Повернуть о ${kyivTime(end)}`
  );
}

/**
 * «вул. Олеся Олександра, 2А» → { street: 'вул. Олеся Олександра', house: '2А' }.
 * Останнє слово — будинок, решта — вулиця.
 */
export function parseAddress(text) {
  const tokens = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  const house = tokens.pop().replace(/^[,.]+|[,.]+$/g, '');
  if (/^(буд\.?|будинок|б\.)$/i.test(tokens.at(-1) ?? '')) tokens.pop();

  const street = tokens.join(' ').replace(/[,]+$/, '').trim();
  if (!street || !house) return null;
  return { street, house };
}

// Латинські літери, які на клавіатурі легко сплутати з кириличними.
const LOOKALIKE = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х' };

/** «2a», «2-А», «2 а» → «2А», щоб порівнювати з тим, що віддає Yasno. */
export function normalizeHouse(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[ABCEHKMOPTX]/g, (letter) => LOOKALIKE[letter])
    .replace(/(\d)\s*[-–]?\s*(?=[А-ЯІЇЄҐ])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const STREET_PREFIX =
  /^(вул\.?|вулиця|просп\.?|проспект|пров\.?|провулок|бульв\.?|бульвар|пл\.?|площа|наб\.?|набережна|узвіз|сел\.?|шосе|тупик|проїзд)\s+/;

export function normalizeStreet(value, { stripPrefix = false } = {}) {
  const base = String(value ?? '')
    .toLowerCase()
    .replace(/[’'`ʼ]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return stripPrefix ? base.replace(STREET_PREFIX, '') : base;
}

/**
 * Обрати вулицю з результатів пошуку. Пошук Yasno поблажливий і часто
 * повертає кілька варіантів («Перемоги» — і вулиця, і селище), тому
 * спершу шукаємо точний збіг, і лише потім погоджуємось на єдиний результат.
 *
 * @returns {{match: object} | {ambiguous: object[]} | {none: true}}
 */
export function pickStreet(query, results) {
  const list = Array.isArray(results) ? results : [];
  if (list.length === 0) return { none: true };

  const full = list.filter((item) => normalizeStreet(item.value) === normalizeStreet(query));
  if (full.length === 1) return { match: full[0] };

  const bare = list.filter(
    (item) =>
      normalizeStreet(item.value, { stripPrefix: true }) ===
      normalizeStreet(query, { stripPrefix: true })
  );
  if (bare.length === 1) return { match: bare[0] };

  if (list.length === 1) return { match: list[0] };
  return { ambiguous: (bare.length ? bare : list).slice(0, 6) };
}
