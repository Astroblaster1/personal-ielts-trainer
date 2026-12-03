# API.md — серверный интерфейс (Worker)

Все адреса начинаются с `/api/` и **требуют входа** через Cloudflare Access (см. `AUTH.md`). Публичной части нет. Пользователь определяется на сервере; идентификатору, присланному браузером, сервер не доверяет.

Запросы на запись принимаются только со страниц самого сайта и только с `Content-Type: application/json`. Ответы никогда не кэшируются (`Cache-Control: no-store`). Ошибки всегда такого вида: `{ "error": { "code": "...", "message": "..." } }`.

## Адреса

| Адрес | Что делает |
|---|---|
| `GET /api/health` | Проверка: `{ ok, time, database }`. `database`: `ok`, `not_ready` (таблицы не созданы), `unavailable`, `not_configured` (база не подключена). Ничего о содержимом базы не раскрывает |
| `GET /api/me` | Кто вошёл: `{ email, source }` |
| `POST /api/sync/push` | Отправить изменения этого устройства |
| `GET /api/sync/pull?since=N&limit=M` | Получить изменения, сделанные после номера `N` (по умолчанию 0, `limit` по умолчанию 50, не больше 80) |

## Отправка изменений (`push`)

```json
{
  "deviceId": "device-aaaaaaaa",
  "changes": [
    { "entity": "vocabulary", "data": { "id": "voc-1", "word": "achieve", "translationRu": "достигать",
                                         "nextReviewAt": 1800000000000, "createdAt": 1800000000000 } }
  ]
}
```

- `entity`: `settings`, `attempt`, `mistake`, `vocabulary`. Остальные виды записей добавляются на следующих этапах.
- За один запрос не больше **15** записей (иначе `413 too_many_changes`). Лимит выбран из-за ограничения Cloudflare: на бесплатном тарифе не больше 50 запросов к базе за одно обращение.
- Каждая запись проверяется отдельно, одна плохая не мешает остальным.
- Удаление слова или ошибки: отправить запись с `deletedAt` (время удаления) и новым `updatedAt`.

Ответ: `{ "results": [...], "cursor": N }`. Для каждой записи в том же порядке:

| `status` | Значение |
|---|---|
| `applied` | записана |
| `ignored` | не записана: `duplicate` (такая версия уже есть) или `older` (в облаке версия новее, она приложена как `current`) |
| `conflict` | не записана: `duplicate_open_mistake` (по этому упражнению уже есть открытая ошибка, она приложена как `current`) |
| `invalid` | запись не прошла проверку, `reason` говорит, какое поле неверно; повторять бессмысленно |
| `retry` | с записью всё в порядке, но в этот раз она не обработана: отправьте её ещё раз |

## Правила

1. Одна и та же запись, отправленная дважды, записывается один раз.
2. Существующая запись заменяется только **более новой** версией (по `updatedAt`). Проигравшая версия сохраняется в журнале конфликтов.
3. Ответы (`attempt`) после записи не меняются, кроме результата `correct` (случай «мой ответ может быть верным»).
4. Время из будущего больше чем на 5 минут сдвигается к текущему.
5. Открытая ошибка по одному упражнению может быть только одна.

## Получение изменений (`pull`)

Ответ: `{ "changes": [{ "seq", "entity", "op", "data" }], "cursor": N, "hasMore": false }`. Запись, изменённая несколько раз, приходит один раз в новейшем виде. `op`: `upsert` или `delete`. Устройство запоминает `cursor` и в следующий раз просит изменения `since=cursor`; пока `hasMore` равно `true`, нужно запрашивать дальше.

## Проверка вручную

На странице сайта откройте консоль браузера (F12 → Console), вставьте и нажмите Enter. Проверка создаёт одно тестовое слово и сразу удаляет его:

```js
const now = Date.now(), id = 'test-' + now;
const body = (extra) => JSON.stringify({ deviceId: 'console-test-0001', changes: [{ entity: 'vocabulary',
  data: { id, word: 'test', translationRu: 'проверка', nextReviewAt: now, createdAt: now, updatedAt: now, ...extra } }] });
const post = (b) => fetch('/api/sync/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: b }).then((r) => r.json());
console.log('1', await post(body({})));                                          // applied
console.log('2', await post(body({})));                                          // ignored, duplicate
console.log('3', await post(body({ deletedAt: now + 1, updatedAt: now + 1 })));  // applied (deleted)
console.log('4', await fetch('/api/sync/pull?since=0').then((r) => r.json()));
```

Ожидается: `applied`, затем `ignored` с `reason: "duplicate"`, затем `applied`, и в последнем ответе одна запись с `op: "delete"`.
