import { saveSchedule } from './store.js';
import { REGIONS, fetchRegionSchedule, fetchRegionStatus } from './schedule-source.js';
import {
  EMERGENCY,
  absoluteIntervals,
  attentionMeansEmergency,
  classifyChange,
  classifyOutage,
  staleHours,
  dueWarnings,
  emergencyEvent,
  renderEmergency,
  renderSchedule,
  renderWarning,
  renderScheduleChange,
  publishedDays,
  scheduleChanges,
  scheduleSnapshot,
} from './schedule.js';
import {
  deleteMessage,
  editCaption,
  editMessage,
  editPhoto,
  getChat,
  pinMessage,
  sendMessage,
  sendPhoto,
  unpinMessage,
} from './telegram.js';
import { imageKey, pinnedImageRows, renderSchedulePng } from './schedule-image.js';
import { kyivNow } from './format.js';
import { groupPoints } from './points.js';

// Дзеркало саме оновлюється раз на кілька хвилин, і файл важить ~300 КБ.
// Тягнути його щохвилини — марнувати і свій трафік, і чужий GitHub.
const REFRESH_MS = 10 * 60 * 1000;
const STATUS_REFRESH_MS = 3 * 60 * 1000;
const STATUS_TRUST_MS = 30 * 60 * 1000;
// Запас у хвилину з хвостиком: бот запускається раз на хвилину, і без
// нього «за 30 хвилин» ловилось уже на 28-й.
const WARN_LEAD_MS = 31.5 * 60 * 1000;
// ДТЕК буває публікує графік і за кілька хвилин сам його виправляє.
// Зміни в межах цього вікна дописуються в той самий допис, а не новим.
const CHANGE_MERGE_MS = 15 * 60 * 1000;

/**
 * Один крок графіків на виклик функції: оновити дані за потреби, потім
 * для кожного чату з адресою — закріпити свіжий графік і попередити про
 * найближче відключення.
 *
 * @returns {Promise<boolean>} чи змінився стан, який треба зберегти
 */
export async function runSchedules(world, now = Date.now()) {
  const states = (world.status.schedules ??= {});
  let changed = false;

  const wanted = world.chats.filter((chat) => chat.schedule?.group);
  const regionsInUse = new Set(wanted.map((chat) => chat.schedule.region ?? 'kyiv'));

  for (const region of regionsInUse) await refreshIfStale(world, region, now);

  for (const chat of world.chats) {
    try {
      if (chat.schedule?.group) {
        if (await syncChat(world, chat, now)) changed = true;
      } else if (states[chat.id]) {
        // Людина вимкнула графік — прибираємо й закріплення.
        await retire(chat.id, states[chat.id]);
        delete states[chat.id];
        changed = true;
      }
    } catch (error) {
      console.error(`[schedule] чат ${chat.id}: ${error.message}`);
    }
  }

  return changed;
}

/**
 * Дві частини з різним темпом: графік раз на 10 хвилин, режим відключень
 * раз на 3. Про початок екстрених відключень хочеться знати швидко, а
 * відповідь Yasno важить 13 КБ проти 300 КБ графіка.
 *
 * Усе лежить в окремому ключі Redis, тож стан чатів це не зачіпає.
 */
async function refreshIfStale(world, region, now) {
  let cache = world.schedules?.[region] ?? null;
  let dirty = false;

  if (!cache || now - cache.fetchedAt >= REFRESH_MS) {
    try {
      const fresh = await fetchRegionSchedule(region, now);
      cache = { ...fresh, status: cache?.status };
      dirty = true;
    } catch (error) {
      // Старі дані лишаються в обігу, а мітка їхнього віку сама з'явиться
      // в закріпленому, коли вони стануть підозріло старими.
      console.error(`[schedule] ${region}: графік не оновився — ${error.message}`);
    }
  }

  if (cache && (!cache.status || now - cache.status.fetchedAt >= STATUS_REFRESH_MS)) {
    try {
      cache = { ...cache, status: await fetchRegionStatus(region, now) };
      dirty = true;
    } catch (error) {
      console.error(`[schedule] ${region}: режим не оновився — ${error.message}`);
    }
  }

  if (dirty) {
    world.schedules[region] = cache;
    await saveSchedule(region, cache);
  }
}

/**
 * Режим групи, але лише свіжий. Якщо Yasno пів години не відповідає,
 * краще визнати, що ми не знаємо, ніж оголосити скасування екстрених
 * відключень, яке нам насправді не повідомляли.
 *
 * Друге джерело — оголошення ДТЕК на сайті. 2 грудня Yasno зранку
 * показав «діє графік» для всіх груп, а ДТЕК і новини писали про
 * аварійні відключення, і бот оголосив їх скасованими посеред аварії.
 * Тож екстрені діють, якщо про це каже хоч одне джерело, а скасовані —
 * лише коли мовчать обидва.
 */
function freshStatus(cache, group, now) {
  if (!staleHours(cache, now) && attentionMeansEmergency(cache?.attention)) return EMERGENCY;

  const status = cache?.status;
  if (!status || now - status.fetchedAt > STATUS_TRUST_MS) return null;
  return status.groups?.[group] ?? null;
}

async function announceEmergency(chat, state, status, region, cache, snapshot, now) {
  if (!state || status == null) return false;

  const event = emergencyEvent(state.emergency, status);
  const changed = state.emergency !== status;
  if (changed) {
    // У журнал, щоб побачити, як Yasno позначає інші режими: досі ми
    // бачили лише EmergencyShutdowns.
    console.log(`[schedule] чат ${chat.id}, група ${chat.schedule.group}: ${state.emergency ?? '—'} → ${status}`);
    state.emergency = status;
  }

  if (event) {
    // Застарілому графіку не віримо: краще без годин, ніж зі вчорашніми.
    // Те саме з оголошенням ДТЕК: застаріле могло лишитись від минулої аварії.
    const stale = staleHours(cache, now);
    const todayCode = stale ? null : snapshot.days[snapshot.today];
    const attention = stale ? null : cache.attention;
    const { hour, minute } = kyivNow(new Date(now));
    await sendMessage(
      chat.id,
      renderEmergency(event, REGIONS[region].nameIn, todayCode, hour * 60 + minute, attention)
    );
  }
  return changed;
}

async function syncChat(world, chat, now) {
  const states = world.status.schedules;
  const region = chat.schedule.region ?? 'kyiv';
  const cache = world.schedules?.[region];
  if (!cache) return false; // ще жодного разу не вдалось завантажити

  const group = chat.schedule.group;
  const snapshot = scheduleSnapshot(cache, group, now);
  const status = freshStatus(cache, group, now);
  const text = renderSchedule({
    group,
    address: chat.schedule.address,
    snapshot,
    cache,
    emergency: status === EMERGENCY,
    now,
  });

  // Під текстом — картинка зі смугами годин. Текст переписується щохвилини,
  // а картинка — лише коли змінився її ключ: години чи нове пів години.
  const { hour, minute } = kyivNow(new Date(now));
  const rows = pinnedImageRows(snapshot, hour * 60 + minute);

  const previous = states[chat.id];
  const next = {
    group,
    days: keepKnownDays(previous, group, snapshot.days),
    text,
    phase: snapshot.phase,
    photo: true,
    imageKey: imageKey(rows),
  };
  const action = classifyChange(previous, next);
  const published = publishedDays(previous, next);
  const dayChanges = scheduleChanges(previous, next, snapshot);
  let changed = false;

  // Закріплене — у своєму try: якщо картинка чи Telegram підведуть,
  // попередження й сповіщення про екстрені мусять працювати далі.
  let pinned = true;
  try {
    if (action === 'new') {
      // У журнал — щоб наступного разу було видно, звідки взявся новий
      // закріплений: однієї такої загадки (6 листопада) вистачило.
      console.log(
        `[schedule] чат ${chat.id}: новий закріплений — ` +
          `було #${previous?.messageId ?? previous?.retireId ?? '—'} (${previous?.phase ?? '—'}, фото: ${Boolean(previous?.photo)}), стало ${next.phase}`
      );
      const sent = await sendPhoto(chat.id, await renderSchedulePng(rows), text);

      // Спершу прибрати старі, потім закріпити новий: Telegram показує лише
      // верхнє закріплення, тож забуті наші лежать саме зверху.
      const old = previous?.messageId ?? previous?.retireId;
      if (old) await retire(chat.id, { messageId: old });
      delete previous?.retireId;
      await clearStalePins(chat.id, sent.message_id);

      try {
        await pinMessage(chat.id, sent.message_id);
      } catch (error) {
        // Без права закріплювати допис усе одно лишається в чаті.
        console.error(`[schedule] чат ${chat.id}: не закріпилось — ${error.message}`);
      }

      // Поверх старого стану, а не з нуля: попередження й режим відключень
      // мають пережити заміну закріпленого. Інакше після кожного оновлення
      // графіка бот забував би, що вже писав про екстрені, і писав би знову.
      states[chat.id] = { ...previous, ...next, messageId: sent.message_id };
      // Коли саме вийшла публікація: ДТЕК часто за кілька хвилин сам себе
      // виправляє, і така правка — не привід для окремого «Було / Стало»
      // під щойно надісланим графіком (див. announceChanges).
      const publishedAt = (states[chat.id].publishedAt ??= {});
      for (const date of published) publishedAt[date] = now;
      changed = true;
    } else if (action === 'edit') {
      try {
        // Якщо картинка не намалювалась, хай хоч текст лишається свіжим:
        // старий ключ у стані змусить спробувати знову за хвилину.
        const png =
          previous.imageKey === next.imageKey
            ? null
            : await renderSchedulePng(rows).catch((error) => {
                console.error(`[schedule] чат ${chat.id}: картинка не намалювалась — ${error.message}`);
                return null;
              });
        if (png) await editPhoto(chat.id, previous.messageId, png, text);
        else await editCaption(chat.id, previous.messageId, text);
        states[chat.id] = png || previous.imageKey === next.imageKey
          ? { ...previous, ...next }
          : { ...previous, ...next, imageKey: previous.imageKey };
      } catch (error) {
        // Дні запам'ятовуємо за будь-якого результату, інакше про ту саму
        // зміну графіка написали б двічі.
        if (/message is not modified/i.test(error.message)) {
          states[chat.id] = { ...previous, ...next };
        } else if (isGone(error)) {
          // Допису справді нема (чи його вже не відредагувати) — наступний
          // виклик надішле новий. id лишаємо, щоб тоді ж відкріпити старий,
          // якщо він ще є.
          console.error(`[schedule] чат ${chat.id}: закріпленого більше нема — ${error.message}`);
          states[chat.id] = { ...previous, ...next, messageId: null, retireId: previous.messageId };
        } else {
          // Збій мережі чи Telegram. Колись саме так з'являвся другий
          // закріплений, а старий лишався висіти. Тепер просто спробуємо
          // переписати той самий допис наступної хвилини: старі текст і
          // ключ картинки лишаються в стані, тож різниця нікуди не зникне.
          console.error(`[schedule] чат ${chat.id}: не відредагувалось, спробуємо ще — ${error.message}`);
          states[chat.id] = { ...previous, ...next, text: previous.text, imageKey: previous.imageKey };
        }
      }
      changed = true;
    }
  } catch (error) {
    pinned = false;
    console.error(`[schedule] чат ${chat.id}: закріплене не оновилось — ${error.message}`);
  }

  // Без оновленого закріпленого дні в стані старі, тож ті самі зміни
  // прийдуть і наступного разу — тоді й напишемо про них, один раз.
  if (pinned && (await announceChanges(chat, states[chat.id], dayChanges, snapshot, now))) changed = true;
  if (await announceEmergency(chat, states[chat.id], status, region, cache, snapshot, now)) changed = true;
  if (await warn(world, chat, cache, states[chat.id], now)) changed = true;
  return changed;
}

/**
 * Окремий допис зі звуком про кожну зміну графіка, без закріплення:
 * у чаті лишається історія «було — стало», а закріплене тим часом уже
 * тихо переписане.
 *
 * Друга зміна того самого дня протягом 15 хвилин після попередньої не
 * надсилається новим дописом, а переписує попередній: «Було» лишається
 * графіком до першої зміни, «Стало» — останнім.
 *
 * Так само 15 хвилин після публікації графіка: правку щойно
 * опублікованого видно в закріпленому, яке тільки-но прийшло зі звуком,
 * і другий допис слідом нічого б не додав.
 */
async function announceChanges(chat, state, changes, snapshot, now) {
  if (!state) return false;
  const notes = (state.changeNotes ??= {});
  const publishedAt = (state.publishedAt ??= {});
  let changed = false;

  for (const [date, at] of Object.entries(publishedAt)) {
    if (now - at >= CHANGE_MERGE_MS) {
      delete publishedAt[date];
      changed = true;
    }
  }
  changes = changes.filter(({ date }) => !(date in publishedAt));

  const render = (date, before, after) =>
    renderScheduleChange({
      group: chat.schedule.group,
      date,
      when: date === snapshot.today ? 'сьогодні' : 'завтра',
      before,
      after,
    });

  // 'ok' — переписано; 'gone' — допису нема, треба новий; 'retry' — збій,
  // спробуємо наступної хвилини.
  const rewrite = async (date, note) => {
    try {
      await editMessage(chat.id, note.messageId, render(date, note.before, note.after));
      return 'ok';
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return 'ok';
      console.error(`[schedule] чат ${chat.id}: допис про зміну не відредагувався — ${error.message}`);
      return isGone(error) ? 'gone' : 'retry';
    }
  };

  for (const [date, note] of Object.entries(notes)) {
    // Минулого разу переписати не вдалось — ще одна спроба, хай і після
    // вікна злиття: інакше в чаті лишилось би неправдиве «Стало».
    if (note.pending) {
      const result = await rewrite(date, note);
      if (result !== 'retry') delete note.pending;
      changed = true;
    }
    if (!note.pending && now - note.at >= CHANGE_MERGE_MS) {
      delete notes[date];
      changed = true;
    }
  }

  for (const { date, before, after } of changes) {
    const note = notes[date];

    if (note) {
      note.after = after;
      note.at = now;
      changed = true;
      const result = await rewrite(date, note);
      if (result === 'ok') {
        delete note.pending;
        continue;
      }
      if (result === 'retry') {
        note.pending = true;
        continue;
      }
      // Допис видалили — пишемо новий, від того, що було щойно.
    }

    const sent = await sendMessage(chat.id, render(date, before, after));
    notes[date] = { messageId: sent.message_id, before, after, at: now };
    changed = true;
  }

  return changed;
}

/**
 * Чи помилка Telegram означає, що допису вже нема або його ніколи не
 * вдасться переписати. Лише тоді є сенс надсилати новий: будь-яка інша
 * помилка — мережа, 429, 5xx — минеться сама.
 */
function isGone(error) {
  return /message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(error.message);
}

/**
 * Попередження за 30 хвилин до запланованого відключення.
 * Лише про «точно немає», без «можливо»: людина має звикнути, що
 * попередження означає справжнє відключення.
 */
async function warn(world, chat, cache, state, now) {
  if (!state) return false;
  const intervals = absoluteIntervals(cache.days, chat.schedule.group, 'off');
  const due = dueWarnings(intervals, state.warned, now, WARN_LEAD_MS);

  // Пам'ятаємо лише майбутні й нещодавні початки, щоб список не ріс вічно.
  const before = state.warned?.length ?? 0;
  state.warned = (state.warned ?? []).filter((start) => Number(start) > now - 24 * 3600 * 1000);
  let changed = state.warned.length !== before;

  for (const { start, end } of due) {
    // «Через пів години вимкнуть» при світлі, якого й так нема (графік не
    // виконали, діють екстрені), звучить як знущання. Датчики знають
    // краще — мовчимо. Позначаємо як попереджене, щоб не написати
    // хвилиною пізніше, якщо світло дадуть перед самим відключенням.
    if (!lightAlreadyOff(world, chat)) await sendMessage(chat.id, renderWarning(start, end, now));
    state.warned.push(String(start));
    changed = true;
  }
  return changed;
}

/** Чи всі точки чату зараз без світла за датчиками. Без датчиків — не знаємо. */
function lightAlreadyOff(world, chat) {
  const points = groupPoints(chat);
  return (
    points.length > 0 &&
    points.every((point) => world.status.devices?.[point.key]?.status === 'down')
  );
}

/**
 * Дні для стану: якщо день на хвилину зник із дзеркала, у стані лишається
 * останній відомий графік. Інакше, коли день повернеться, бот прийняв би
 * це за нову публікацію і надіслав би ще один закріплений зі звуком.
 */
function keepKnownDays(previous, group, days) {
  if (previous?.group !== group) return days;
  const out = {};
  for (const [date, code] of Object.entries(days)) {
    const known = previous.days?.[date];
    out[date] = code === '-' && known && known !== '-' ? known : code;
  }
  return out;
}

/** Старе закріплення: відкріпити й видалити, щоб у чаті не лишалось застарілих графіків. */
async function retire(chatId, state) {
  if (!state?.messageId) return;
  await unpinMessage(chatId, state.messageId).catch(() => {});
  // Видалити можна лише повідомлення, молодші за 48 годин. Старіше просто
  // лишиться відкріпленим — гірше від цього нікому.
  await deleteMessage(chatId, state.messageId).catch(() => {});
}

/**
 * Прибрати всі свої старі закріплені графіки, про які бот міг забути.
 *
 * Стан у Redis — не єдине джерело правди: якщо він хоч раз розійдеться з
 * чатом (два виклики перекрились, функцію обірвало посеред запису), старе
 * закріплення лишиться висіти назавжди, бо його id ніде більше нема. Тож
 * перед новим закріпленням питаємо сам Telegram, що закріплено зверху, і
 * знімаємо, поки це наш графік. Чуже закріплення зупиняє цикл: не наше —
 * не чіпаємо.
 */
async function clearStalePins(chatId, keepId) {
  let last = null;
  for (let step = 0; step < 10; step += 1) {
    const pinned = (await getChat(chatId).catch(() => null))?.pinned_message;
    // Те саме вдруге — відкріпити не вийшло (нема права), далі марно.
    if (!pinned || pinned.message_id === keepId || pinned.message_id === last) return;
    last = pinned.message_id;
    const text = pinned.text ?? pinned.caption ?? '';
    if (!text.startsWith('Графік відключень')) return;
    console.log(`[schedule] чат ${chatId}: знімаю забуте закріплення #${pinned.message_id}`);
    await retire(chatId, { messageId: pinned.message_id });
  }
}

/** Проміжки «точно немає світла» для групи чату — для звіту дня. */
export function scheduledOff(world, chat) {
  const group = chat.schedule?.group;
  const cache = world.schedules?.[chat.schedule?.region ?? 'kyiv'];
  if (!group || !cache) return null;
  return absoluteIntervals(cache.days, group, 'off');
}

/**
 * Звідки зникло світло в чаті, для рядка під «Електропостачання зникло».
 * Без адреси чи зі застарілим графіком — null: краще промовчати, ніж
 * назвати планове відключення аварією.
 */
export function outageCause(world, chat, now = Date.now()) {
  const group = chat.schedule?.group;
  const cache = world.schedules?.[chat.schedule?.region ?? 'kyiv'];
  if (!group || !cache) return null;

  const emergency = freshStatus(cache, group, now) === EMERGENCY;
  if (!emergency && staleHours(cache, now)) return null;

  return classifyOutage({
    off: absoluteIntervals(cache.days, group, 'off'),
    maybe: absoluteIntervals(cache.days, group, 'maybe'),
    emergency,
    now,
  });
}
