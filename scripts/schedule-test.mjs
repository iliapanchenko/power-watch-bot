/**
 * Логіка графіків відключень, без мережі.
 *
 *   node scripts/schedule-test.mjs
 */
import {
  absoluteIntervals,
  attentionMeansEmergency,
  classifyChange,
  classifyOutage,
  dayIntervals,
  dueWarnings,
  EMERGENCY,
  emergencyEvent,
  encodeDay,
  formatMinutes,
  kyivLocalToMs,
  normalizeHouse,
  overlapSeconds,
  parseAddress,
  pickStreet,
  publishedDays,
  renderEmergency,
  renderSchedule,
  renderWarning,
  renderScheduleChange,
  scheduleChanges,
  scheduleSnapshot,
} from '../lib/schedule.js';
import { renderCause, renderScheduleSplit } from '../lib/messages.js';
import { imageKey, pinnedImageRows, renderSchedulePng, renderScheduleSvg, weekday } from '../lib/schedule-image.js';

let failures = 0;
function expect(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(
    `${ok ? '✅' : '❌'} ${label}` +
      (ok ? '' : `\n   отримав:  ${JSON.stringify(actual)}\n   очікував: ${JSON.stringify(expected)}`)
  );
}

const MIN = 60000;
const span = (list) => list.map((i) => `${formatMinutes(i.from)}–${formatMinutes(i.to)}${i.kind === 'maybe' ? '?' : ''}`);

// --- години → проміжки ------------------------------------------------------

// Справжній графік групи 4.1 на 14.10.2026, як його віддало дзеркало ДТЕК.
const real = {};
'first yes yes yes yes yes yes yes yes yes yes yes yes yes yes yes yes no no no first yes yes yes'
  .split(' ')
  .forEach((value, index) => (real[String(index + 1)] = value));

const code = encodeDay(real);
expect('кодування доби', code, 'fyyyyyyyyyyyyyyyynnnfyyy');
expect('справжній графік 4.1 читається як на сайті ДТЕК', span(dayIntervals(code)), ['00:00–00:30', '17:00–20:30']);

expect('друга половина + перша половина злипаються', span(dayIntervals('ysfyyyyyyyyyyyyyyyyyyyyy')), ['01:30–02:30']);
expect('«точно» і «можливо» не злипаються', span(dayIntervals('nmyyyyyyyyyyyyyyyyyyyyyy')), ['00:00–01:00', '01:00–02:00?']);
expect('відключення до кінця доби', span(dayIntervals('yyyyyyyyyyyyyyyyyyyyyynn')), ['22:00–24:00']);
expect('день без відключень', dayIntervals('y'.repeat(24)), []);
expect('невідоме значення трактується як «можливо»', span(dayIntervals('?' + 'y'.repeat(23))), ['00:00–01:00?']);

// --- київський час ----------------------------------------------------------

const oct14 = 1791925200 * 1000; // 14.10.2026 00:00 за Києвом, ключ із дзеркала
expect('17:00 за Києвом улітку = 14:00 UTC', new Date(kyivLocalToMs(oct14, 17 * 60)).toISOString(), '2026-10-14T14:00:00.000Z');

// 25.10.2026 о 04:00 годинник переводять на 03:00, доба триває 25 годин.
const oct25 = Date.UTC(2026, 9, 24, 21);
expect('переведення на зимовий: 10:00 = 08:00 UTC', new Date(kyivLocalToMs(oct25, 600)).toISOString(), '2026-10-25T08:00:00.000Z');
expect('переведення на зимовий: 02:00 ще за літнім = 23:00 UTC', new Date(kyivLocalToMs(oct25, 120)).toISOString(), '2026-10-24T23:00:00.000Z');

// 29.03.2026 о 03:00 годинник переводять на 04:00, доба триває 23 години.
const mar29 = Date.UTC(2026, 2, 28, 22);
expect('переведення на літній: 10:00 = 07:00 UTC', new Date(kyivLocalToMs(mar29, 600)).toISOString(), '2026-03-29T07:00:00.000Z');

// --- перетин відключення з графіком -----------------------------------------

const days = [{ date: '2026-10-14', start: oct14, groups: { '4.1': code } }];
const off = absoluteIntervals(days, '4.1');
// 4–5 листопада: 22:00–24:00 і 00:00–03:00 — одне відключення через північ.
const nov4 = Date.UTC(2026, 10, 3, 22);
const nov5 = Date.UTC(2026, 10, 4, 22);
const acrossMidnight = absoluteIntervals(
  [
    { date: '2026-11-04', start: nov4, groups: { '4.1': 'y'.repeat(22) + 'nn' } },
    { date: '2026-11-05', start: nov5, groups: { '4.1': 'nnn' + 'y'.repeat(5) + 'nn' + 'y'.repeat(14) } },
  ],
  '4.1'
);
expect(
  'відключення через північ склеюється в одне',
  acrossMidnight.map((i) => [i.start, i.end]),
  [[kyivLocalToMs(nov4, 22 * 60), kyivLocalToMs(nov5, 180)], [kyivLocalToMs(nov5, 480), kyivLocalToMs(nov5, 600)]]
);
expect(
  'о 23:31 попереджати нема про що — світла й так нема',
  dueWarnings(acrossMidnight, [String(kyivLocalToMs(nov4, 22 * 60))], kyivLocalToMs(nov4, 23 * 60 + 31)).length,
  0
);

expect('абсолютні проміжки', off.map((i) => [new Date(i.start).toISOString().slice(11, 16), new Date(i.end).toISOString().slice(11, 16)]), [['21:00', '21:30'], ['14:00', '17:30']]);

const at = (h, m = 0) => kyivLocalToMs(oct14, h * 60 + m);
expect('світла не було 16:50–17:40: за графіком 40 хв', overlapSeconds(at(16, 50), at(17, 40), off), 40 * 60);
expect('відключення повністю поза графіком', overlapSeconds(at(12), at(13), off), 0);
expect('відключення, що накрило обидва проміжки', overlapSeconds(at(0), at(21), off), (30 + 210) * 60);
expect('порожній проміжок', overlapSeconds(at(18), at(18), off), 0);

// --- що робити із закріпленим ------------------------------------------------

const base = { messageId: 10, group: '4.1', days: { '2026-10-14': code, '2026-10-15': '-' }, text: 'A' };
expect('ще нічого не закріплено → новий допис', classifyChange(undefined, base), 'new');
expect('змінилась група → новий допис', classifyChange(base, { ...base, group: '5.1' }), 'new');
expect('нічого не змінилось → нічого', classifyChange(base, { ...base }), 'none');
expect('змінився текст → тихо переписати', classifyChange(base, { ...base, text: 'B' }), 'edit');
expect(
  'ДТЕК змінив години → закріплене лише переписати',
  classifyChange(base, { ...base, days: { '2026-10-14': 'y'.repeat(24), '2026-10-15': '-' }, text: 'B' }),
  'edit'
);
const day = { ...base, phase: 'day' };
const evening = { ...base, phase: 'evening', text: 'E' };
expect('23:45 → той самий допис тихо стає «на завтра»', classifyChange(day, evening), 'edit');
expect('23:46 → нічого', classifyChange(evening, { ...evening }), 'none');
expect(
  'північ → тихо переписати «Завтра» на «Сьогодні»',
  classifyChange(evening, { ...base, phase: 'day', days: { '2026-10-15': '-', '2026-10-16': '-' }, text: 'C' }),
  'edit'
);
expect('закріплене видалили руками → новий допис', classifyChange({ ...base, messageId: null }, base), 'new');

const other = 'y'.repeat(17) + 'nnn' + 'y'.repeat(4);
const withTomorrowPublished = { ...base, days: { '2026-10-14': code, '2026-10-15': other }, text: 'B' };
expect('опублікували графік на завтра → новий допис зі звуком', classifyChange(base, withTomorrowPublished), 'new');
expect('…і саме цей день — опублікований', publishedDays(base, withTomorrowPublished), ['2026-10-15']);
expect(
  'увечері після 23:45 опублікували → теж новий допис',
  classifyChange({ ...evening }, { ...withTomorrowPublished, phase: 'evening' }),
  'new'
);
expect(
  'північ, а на новий день графік уже є → новий допис',
  classifyChange(base, { ...base, days: { '2026-10-15': '-', '2026-10-16': other }, text: 'C' }),
  'new'
);
expect(
  'зранку опублікували сьогоднішній → новий допис',
  classifyChange({ ...base, days: { '2026-10-15': '-', '2026-10-16': '-' } }, { ...base, days: { '2026-10-15': other, '2026-10-16': '-' }, text: 'C' }),
  'new'
);

// --- окремі дописи про зміни -------------------------------------------------

const daySnap = { today: '2026-10-14', tomorrow: '2026-10-15', phase: 'day' };
expect('перший показ → про зміни мовчимо', scheduleChanges(undefined, base, daySnap), []);
expect('нічого не змінилось → мовчимо', scheduleChanges(base, { ...base }, daySnap), []);
expect(
  'змінились години на сьогодні',
  scheduleChanges(base, { ...base, days: { '2026-10-14': other, '2026-10-15': '-' } }, daySnap),
  [{ date: '2026-10-14', before: code, after: other }]
);
expect(
  'публікація — не «Було / Стало»: про неї новий закріплений',
  scheduleChanges(base, { ...base, days: { '2026-10-14': code, '2026-10-15': other } }, daySnap),
  []
);
expect(
  'день зник із даних → це збій, не зміна',
  scheduleChanges(
    { ...base, days: { '2026-10-14': code, '2026-10-15': other } },
    { ...base, days: { '2026-10-14': code, '2026-10-15': '-' } },
    daySnap
  ),
  []
);
expect('змінилась група → це не зміна графіка', scheduleChanges(base, { ...base, group: '5.1', days: { '2026-10-14': other } }, daySnap), []);
expect(
  'північ, на новий день графіка ще нема → мовчимо',
  scheduleChanges(base, { ...base, days: { '2026-10-15': '-', '2026-10-16': '-' } }, { today: '2026-10-15', tomorrow: '2026-10-16', phase: 'day' }),
  []
);
expect(
  'після 23:45 сьогоднішній день уже не цікавий',
  scheduleChanges(
    { ...base, days: { '2026-10-14': code, '2026-10-15': other } },
    { ...base, days: { '2026-10-14': other, '2026-10-15': code } },
    { ...daySnap, phase: 'evening' }
  ),
  [{ date: '2026-10-15', before: other, after: code }]
);

const changeText = renderScheduleChange({ group: '4.1', date: '2026-10-14', when: 'сьогодні', before: code, after: other });
expect('заголовок допису про зміну', changeText.split('\n')[0], '<b>🔄 Зміни в графіку відключень на сьогодні, 14 жовтня</b>');
expect('було й стало', changeText.includes('<b>Було:</b>\n⚫ 00:00–00:30') && changeText.includes('<b>Стало:</b>\n⚫ 17:00–20:00'), true);
expect('Було — увесь день, разом з минулим', changeText.includes('<b>Було:</b>\n⚫ 00:00–00:30\n⚫ 17:00–20:30'), true);
expect(
  'зміну скасували',
  renderScheduleChange({ group: '4.1', date: '2026-10-14', when: 'сьогодні', before: code, after: code }).split('\n\n')[1],
  '↩️ Зміну скасовано, діє попередній графік'
);

// --- попередження -----------------------------------------------------------

const intervals = [{ start: 100 * MIN, end: 200 * MIN }];
expect('за 20 хв до відключення — пора', dueWarnings(intervals, [], 80 * MIN).length, 1);
expect('за 40 хв — ще зарано', dueWarnings(intervals, [], 60 * MIN).length, 0);
expect('вже попереджали — вдруге не треба', dueWarnings(intervals, [String(100 * MIN)], 80 * MIN).length, 0);

const offAt = kyivLocalToMs(oct14, 22 * 60 + 30);
const backAt = kyivLocalToMs(oct14, 24 * 60);
expect(
  'спіймали за 28 хв — однаково «через 30 хв»',
  renderWarning(offAt, backAt, offAt - 28 * MIN - 10000).split('\n')[0],
  '⏰ Через 30 хв, о 22:30, за графіком вимкнуть світло'
);
expect('за 31 хв — теж 30', renderWarning(offAt, backAt, offAt - 31 * MIN).startsWith('⏰ Через 30 хв'), true);
expect('адресу вказали за 10 хв до відключення — чесні 10', renderWarning(offAt, backAt, offAt - 10 * MIN).startsWith('⏰ Через 10 хв'), true);
expect('відключення вже почалось — не попереджаємо', dueWarnings(intervals, [], 110 * MIN).length, 0);

// --- адреси -----------------------------------------------------------------

expect('адреса з комою', parseAddress('вул. Олеся Олександра, 2А'), { street: 'вул. Олеся Олександра', house: '2А' });
expect('адреса з «буд.»', parseAddress('Хрещатик буд. 22'), { street: 'Хрещатик', house: '22' });
expect('лише одне слово — не адреса', parseAddress('Хрещатик'), null);
expect('латинська «a» → кирилична', normalizeHouse('2a'), '2А');
expect('«2-А» → «2А»', normalizeHouse('2-А'), '2А');
expect('«2 а» → «2А»', normalizeHouse('2 а'), '2А');
expect('дріб лишається дробом', normalizeHouse('12/14'), '12/14');

const pobedy = [{ id: 1, value: 'вул. Перемоги' }, { id: 2, value: 'сел. Перемоги' }];
expect('«Перемоги» — неоднозначно', Boolean(pickStreet('Перемоги', pobedy).ambiguous), true);
expect('«вул. Перемоги» — точно', pickStreet('вул. Перемоги', pobedy).match?.id, 1);
expect('регістр не важить', pickStreet('ВУЛ. перемоги', pobedy).match?.id, 1);
expect('нічого не знайдено', pickStreet('х', []), { none: true });

// --- закріплене повідомлення ------------------------------------------------

const cache = { lastUpdated: new Date(at(16, 31)).toISOString(), dtekUpdate: '14.10.2026 14:05', days };
const snapshot = scheduleSnapshot(cache, '4.1', at(16, 45));
expect('сьогодні й завтра за Києвом', [snapshot.today, snapshot.tomorrow], ['2026-10-14', '2026-10-15']);
expect('завтрашнього графіка ще нема', snapshot.days['2026-10-15'], '-');
expect('о 16:45 — денна фаза', snapshot.phase, 'day');
expect('о 23:44 — ще денна', scheduleSnapshot(cache, '4.1', at(23, 44)).phase, 'day');
expect('о 23:45 — вечірня', scheduleSnapshot(cache, '4.1', at(23, 45)).phase, 'evening');

const eveningText = renderSchedule({
  group: '4.1',
  snapshot: scheduleSnapshot(cache, '4.1', at(23, 45)),
  cache,
  now: at(23, 45),
});
expect('увечері заголовок «на завтра»', eveningText.startsWith('<b>Графік відключень на завтра, група 4.1</b>'), true);
expect('увечері лише завтрашній день', [eveningText.includes('Сьогодні'), eveningText.includes('Завтра, 15 жовтня')], [false, true]);
expect('увечері «ще не опублікований» доречний', eveningText.includes('Графік ще не опублікований'), true);

const text = renderSchedule({ group: '4.1', address: 'вул. Олеся Олександра, 2А', snapshot, cache, now: at(16, 45) });
expect('у графіку видно, на котру ДТЕК його опублікував', text.includes('Дані ДТЕК на 14.10.2026 14:05'), true);
expect('завтра не опубліковано — блоку «Завтра» нема зовсім', text.includes('Завтра'), false);

const published = renderSchedule({
  group: '4.1',
  snapshot: { ...snapshot, days: { ...snapshot.days, '2026-10-15': 'yyyyyyyynnnyyyyyyyyyyyyy' } },
  cache,
  now: at(20, 0),
});
expect('графік на завтра з\'явився — блок є', published.includes('Завтра, 15 жовтня</b>\n⚫ 08:00–11:00'), true);

// Сьогодні — лише те, що попереду. Графік дня: 00:00–00:30 і 17:00–20:30.
const withTomorrow = { ...snapshot, days: { ...snapshot.days, '2026-10-15': 'yyyyyyyynnnyyyyyyyyyyyyy' } };
const render = (h, m, snap) => renderSchedule({ group: '4.1', snapshot: snap, cache, now: at(h, m) });

const afternoon = render(16, 45, snapshot);
expect('о 16:45 нічного 00:00–00:30 уже нема', afternoon.includes('00:00–00:30'), false);
expect('о 16:45 вечірнє 17:00–20:30 є', afternoon.includes('17:00–20:30'), true);
expect('світло є — коли наступне відключення', afternoon.includes('💡 Наступне відключення о 17:00 (через 15 хвилин)'), true);
expect('суми за день більше нема', /без світла \d/i.test(afternoon), false);

const during = render(18, 0, withTomorrow);
expect('о 18:00 відключення триває — сьогодні ще показуємо', during.includes('Сьогодні'), true);
expect(
  '…і видно, коли увімкнуть',
  during.includes('🔌 Зараз світла немає, за графіком увімкнуть о 20:30 (через 2 години 30 хвилин)'),
  true
);
expect('у завтрашньому дні рядка «що зараз» нема', /Завтра[^]*(🔌|💡)/u.test(during), false);

const renderAt = (h, m, todayCode, tomorrowCode) =>
  renderSchedule({
    group: '4.1',
    snapshot: { ...snapshot, days: { '2026-10-14': todayCode, '2026-10-15': tomorrowCode } },
    cache,
    now: at(h, m),
  });
const lateOff = 'y'.repeat(21) + 'nnn';
expect(
  'відключення до 24:00 триває й після півночі — увімкнуть о 02:00',
  renderAt(22, 0, lateOff, 'nn' + 'y'.repeat(22)).includes('увімкнуть о 02:00 (через 4 години)'),
  true
);
expect(
  'графіка на завтра нема — чесно 24:00',
  renderAt(22, 0, lateOff, '-').includes('увімкнуть о 24:00 (через 2 години)'),
  true
);
expect(
  'зараз «можливо»',
  renderAt(10, 0, 'y'.repeat(9) + 'mm' + 'y'.repeat(13), '-').includes('◌ Зараз можливе відключення, до 11:00'),
  true
);

const lateWithTomorrow = render(21, 0, withTomorrow);
expect('о 21:00 сьогодні все позаду, а завтра є — «Сьогодні» не показуємо', lateWithTomorrow.includes('Сьогодні'), false);
expect('…і лишається лише завтра', lateWithTomorrow.includes('Завтра, 15 жовтня'), true);

const lateNoTomorrow = render(21, 0, snapshot);
expect(
  'о 21:00 без графіка на завтра — пишемо, що більше нічого не буде',
  lateNoTomorrow.includes('⚡ Більше відключень сьогодні не заплановано'),
  true
);
expect('свіжі дані — без попередження', text.includes('⚠️'), false);
const stale = renderSchedule({ group: '4.1', snapshot, cache, now: at(16, 31) + 8 * 3600 * 1000 });
expect('дані старші за 6 годин — попередження', stale.includes('⚠️ Джерело не оновлювалось'), true);

// --- екстрені відключення ---------------------------------------------------

expect('уперше бачимо, а екстрені вже тривають', emergencyEvent(undefined, EMERGENCY), 'active');
expect('уперше бачимо, звичайний режим — мовчимо', emergencyEvent(undefined, 'ScheduleApplies'), null);
expect('почались', emergencyEvent('ScheduleApplies', EMERGENCY), 'started');
expect('скінчились', emergencyEvent(EMERGENCY, 'ScheduleApplies'), 'ended');
expect('скінчились, хоч слово й невідоме заздалегідь', emergencyEvent(EMERGENCY, 'WhateverYasnoSays'), 'ended');
expect('тривають далі — мовчимо', emergencyEvent(EMERGENCY, EMERGENCY), null);
expect('Yasno не відповів — це не скасування', emergencyEvent(EMERGENCY, null), null);

expect(
  'текст про скасування — як попросили',
  renderEmergency('ended', 'Києві'),
  '✅ Екстрені відключення скасовано\nВідключення відбуваються за графіком'
);
expect(
  'скасування з годинами, що лишились на сьогодні',
  renderEmergency('ended', 'Києві', 'yyyyyynnnnnyyynnnnnnnnyy', 19 * 60 + 16),
  '✅ Екстрені відключення скасовано\nВідключення відбуваються за графіком\n\n<b>Далі сьогодні:</b>\n⚫ 14:00–22:00'
);
expect(
  'скасування, коли сьогодні вже все позаду',
  renderEmergency('ended', 'Києві', 'yyyyyynnnnnyyynnnnnnnnyy', 22 * 60 + 30).split('\n\n')[1],
  '⚡ Сьогодні за графіком більше відключень немає'
);
expect(
  'скасування без опублікованого графіка — лише сам факт',
  renderEmergency('ended', 'Києві', '-', 600),
  '✅ Екстрені відключення скасовано\nВідключення відбуваються за графіком'
);
expect('текст про початок', renderEmergency('started', 'Києві').split('\n')[0], '🚨 У Києві почались екстрені відключення');
expect(
  'початок з оголошенням ДТЕК — цитатою під текстом',
  renderEmergency('started', 'Києві', null, 0, 'Через атаку <на> енергооб’єкти').split('\n\n')[1],
  '<blockquote>ДТЕК: Через атаку &lt;на&gt; енергооб’єкти</blockquote>'
);
expect('без оголошення — як раніше', renderEmergency('started', 'Києві').includes('blockquote'), false);
expect('скасування оголошення не показує', renderEmergency('ended', 'Києві', null, 0, 'щось').includes('ДТЕК:'), false);

const withEmergency = renderSchedule({ group: '4.1', snapshot, cache, emergency: true, now: at(16, 45) });
expect('у закріпленому рядок про екстрені — одразу під заголовком', withEmergency.split('\n\n')[1], '🚨 Зараз діють екстрені відключення, графік може не виконуватись');

// --- звідки зникло світло ----------------------------------------------------

const offToday = absoluteIntervals(days, '4.1', 'off'); // 00:00–00:30 і 17:00–20:30
const cause = (h, m, extra = {}) => classifyOutage({ off: offToday, maybe: [], emergency: false, now: at(h, m), ...extra });

expect('о 17:01 — за графіком, до 20:30', cause(17, 1), { kind: 'scheduled', until: at(20, 30) });
expect('о 16:55 — ДТЕК вимкнув на 5 хв раніше, все одно за графіком', cause(16, 55).kind, 'scheduled');
expect('о 16:40 — це вже не «трохи раніше», а поза графіком', cause(16, 40).kind, 'unscheduled');
expect('о 12:00 — поза графіком', cause(12, 0).kind, 'unscheduled');
expect('о 20:30 рівно — графік уже скінчився', cause(20, 30).kind, 'unscheduled');
expect('екстрені важать більше за графік', cause(17, 1, { emergency: true }).kind, 'emergency');
expect('графіка нема зовсім — нічого не стверджуємо', classifyOutage({ off: null, maybe: null, emergency: false, now: at(12, 0) }), null);

const night = [{ start: at(22, 0), end: at(24, 0) }, { start: at(24, 0), end: at(26, 0) }];
expect('проміжки через північ злипаються: до 02:00', classifyOutage({ off: night, now: at(23, 0) }).until, at(26, 0));

const maybeIntervals = [{ start: at(9, 0), end: at(10, 0) }];
expect('«можливе» відключення', classifyOutage({ off: [], maybe: maybeIntervals, now: at(9, 5) }), { kind: 'maybe', until: at(10, 0) });

expect('рядок для планового', renderCause({ kind: 'scheduled', until: at(20, 30) }), '📅 За графіком, світло мають повернути о 20:30');
expect('рядок для аварії', renderCause({ kind: 'unscheduled' }), '⚠️ Поза графіком — схоже на аварію чи ремонтні роботи');
expect('без причини — без рядка', renderCause(null), null);

// --- звіт дня ---------------------------------------------------------------

expect('без графіка — без рядка', renderScheduleSplit(3600, undefined), null);
expect('усе за графіком', renderScheduleSplit(3600, 3600), '↳ усе за графіком');
expect('усе поза графіком', renderScheduleSplit(3600, 0), '↳ усе поза графіком');
expect('порівну', renderScheduleSplit(7200, 3600), '↳ за графіком 1 годину, поза графіком 1 годину');

// --- картинка ------------------------------------------------------------------

expect('день тижня', [weekday('2026-11-09'), weekday('2026-11-15')], ['Пн', 'Нд']);

const imageSnap = { today: '2026-11-09', tomorrow: '2026-11-10', phase: 'day', days: { '2026-11-09': code, '2026-11-10': '-' } };
expect(
  'удень на картинці сьогодні з рискою і завтра',
  pinnedImageRows(imageSnap, 845),
  [{ label: 'Пн', code, nowMinute: 845 }, { label: 'Вт', code: '-' }]
);
expect('з 23:45 — лише завтра', pinnedImageRows({ ...imageSnap, phase: 'evening' }, 1425), [{ label: 'Вт', code: '-' }]);

const keyAt = (minute) => imageKey(pinnedImageRows(imageSnap, minute));
expect('у межах пів години картинка та сама', keyAt(840) === keyAt(869), true);
expect('нове пів години — нова картинка', keyAt(869) === keyAt(870), false);
expect(
  'змінились години — нова картинка',
  keyAt(840) === imageKey(pinnedImageRows({ ...imageSnap, days: { ...imageSnap.days, '2026-11-09': 'y'.repeat(24) } }, 840)),
  false
);

const svg = renderScheduleSvg([{ label: 'Пн', code: 'yyyyyyyynnnfyyyyyyyyyyyy', nowMinute: 600 }, { label: 'Вт', code: '-' }]);
// 08–11 цілі години й перша половина 11-ї: 4 червоні прямокутники (п'ятий — у легенді).
expect('години й половинка без світла', (svg.match(/fill="#e5533d"/g) ?? []).length - 1, 4);
expect('неопублікований день — сірий з підписом', svg.includes('графік ще не опублікований'), true);
expect('підписана кожна година', (svg.match(/text-anchor="middle" fill="#8e8e93">\d\d</g) ?? []).length, 23);
expect('година «зараз» виділена', svg.includes('font-weight="700" text-anchor="middle" fill="#f2f2f7">10<'), true);

const png = await renderSchedulePng([{ label: 'Пн', code: 'yyyyyyyynnnfyyyyyyyyyyyy', nowMinute: 600 }]);
expect('PNG малюється зі шрифтом із репозиторію', png.subarray(1, 4).toString(), 'PNG');

// --- оголошення ДТЕК ------------------------------------------------------------

expect(
  'оголошення 2 грудня — екстрені',
  attentionMeansEmergency(
    'Через атаку на енергообʼєкти в столиці зафіксовано аварійні відключення світла, через це стабілізаційні графіки не діють.'
  ),
  true
);
expect('«екстрені відключення»', attentionMeansEmergency('У Києві застосовуються екстрені відключення'), true);
expect('«графік не діє»', attentionMeansEmergency('Наразі графік не діє'), true);
expect('звичайне оголошення — ні', attentionMeansEmergency('Відключення відбуваються за графіками стабілізаційних відключень'), false);
expect('оголошення нема — ні', attentionMeansEmergency(null), false);

console.log(failures === 0 ? '\nВсе зійшлось.' : `\nПровалів: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
