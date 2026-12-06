<p align="center">
  <img src="logo.svg" width="72" alt="AniReko">
</p>

<h1 align="center">AniReko — трекер аниме для Chrome</h1>

<p align="center">
  Смотрите аниме на любом сайте — AniReko узнает тайтл и серию и запомнит, где вы остановились.
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/leojnckhalnjpfcpiabhdcgnnlfppdap"><b>Установить из Chrome Web Store</b></a>
  · <a href="https://anireko.com/ru/extension/">Сайт</a>
  · <a href="https://anireko.com/ru/privacy#browser-extension">Конфиденциальность</a>
  · <a href="#english">English</a>
</p>

<p align="center">
  <img src="docs/screenshots/popup.png" width="300" alt="Окно расширения: распознанное аниме, совместимость, «Где остановился» и календарь активности">
  &nbsp;
  <img src="docs/screenshots/resume.png" width="320" alt="Подсказка «Где остановился» на странице с аниме">
</p>

## Что умеет

- **Узнаёт, что вы смотрите.** Название, серию и озвучку — прямо в HTML5-плеере, в том числе во встроенных плеерах других сайтов. Если совпадение спорное, предложит выбрать тайтл вручную.
- **Помнит, где вы остановились.** При открытии страницы с аниме покажет серию и время, на котором вы закончили.
- **Ведёт статистику.** Календарь активности за 12 недель: что и сколько вы смотрели в каждый день.
- **Показывает совместимость.** Процент совпадения тайтла с вашим вкусом в AniReko.
- **Синхронизирует с аккаунтом — по желанию.** Статус и прогресс попадают в ваш список на anireko.com, серии отмечаются просмотренными автоматически.

Интерфейс на русском и английском, по языку Chrome.

## Как пользоваться

1. Установите расширение из [Chrome Web Store](https://chromewebstore.google.com/detail/leojnckhalnjpfcpiabhdcgnnlfppdap).
2. Откройте страницу с аниме и запустите видео.
3. Нажмите значок AniReko на панели Chrome.

Чтобы синхронизировать прогресс, войдите на [anireko.com](https://anireko.com) и включите синхронизацию в окне расширения.

<details>
<summary><b>Не работает на сайте?</b></summary>

- **«Нет подключения к странице».** Chrome не дал расширению доступ к сайту. Откройте меню расширений → AniReko → **Доступ к сайтам** и разрешите доступ, затем перезагрузите страницу.
- **Аниме определилось неверно.** Нажмите «Не то аниме?» в окне расширения и выберите правильный тайтл — выбор запомнится в этом браузере.
- **Расширение только что обновилось.** Перезагрузите вкладку с видео.

Не помогло — [создайте issue](https://github.com/IchBinArtem/anireko-extension/issues) и укажите сайт.
</details>

## Приватность

- Без рекламы и без продажи данных.
- Для распознавания отправляется только очищенное название тайтла — не адрес страницы и не видео.
- История просмотра хранится в браузере. На сервер прогресс уходит, только если вы сами включили синхронизацию.
- Удалить все локальные данные можно одной кнопкой в настройках расширения.

Подробно: [политика конфиденциальности](https://anireko.com/ru/privacy#browser-extension), [какие данные и куда уходят](extension/NETWORK.md), [зачем нужны разрешения](extension/PERMISSIONS.md).

## Для разработчиков

**Установить из исходников:** `chrome://extensions` → включить **Режим разработчика** → **Загрузить распакованное** → папка `extension`.

```bash
# юнит-тесты
node --test extension/tests/*.test.js

# e2e в Chromium с локальным фикстур-сервером
cd tests/e2e && npm ci && npx playwright test -c playwright.extension.config.ts

# локальная сборка ZIP в dist/
python extension/scripts/build_dev.py
```

Релиз публикуется в Chrome Web Store автоматически при пуше тега `v*` ([workflow](.github/workflows/extension-release.yml)).

Устройство расширения и подробности поведения — в [extension/README.md](extension/README.md). Уязвимости — по [SECURITY.md](extension/SECURITY.md).

## English

AniReko recognizes the anime, episode and voice track you're watching on any site with an HTML5 player, remembers where you stopped, keeps a 12-week activity calendar, shows how well a title matches your taste, and — only if you turn it on — syncs your progress with your [AniReko](https://anireko.com) account. No ads, no data selling; only the cleaned title is sent for recognition.

[Install from Chrome Web Store](https://chromewebstore.google.com/detail/leojnckhalnjpfcpiabhdcgnnlfppdap) · [Privacy](https://anireko.com/en/privacy#browser-extension)

## Лицензия

[MIT](LICENSE)
