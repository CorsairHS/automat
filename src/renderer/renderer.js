const FIELD_LABELS = {
  email: 'Email',
  username: 'Login',
  password: 'Haslo',
  clientId: 'Client ID',
  clientSecret: 'Client Secret',
  orgId: 'ID organizacji/firmy (z URL panelu po przelaczeniu firmy, np. /fleet/<ORG_ID>/)',
  baseUrl: 'Adres panelu PartnerTax (np. https://app.twoja-firma.pl)',
};

const FIELD_TYPES = {
  email: 'text',
  username: 'text',
  password: 'password',
  clientId: 'text',
  clientSecret: 'password',
  orgId: 'text',
  baseUrl: 'text',
};

let CONFIG = null;
const statusElements = new Map();
const runButtons = new Map();
let uploadStatusElement = null;
let deleteStatusElement = null;
let reportAccountsCache = [];
let downloadAllButton = null;
let downloadAllStatusElement = null;
let downloadAllControlsElement = null;
// Konta zdublowane do zakladki Gwarant (przycisk "Dodaj do gwaranta" na karcie konta) -
// osobna checklista/"Pobierz wszystkie" w tej zakladce, calkowicie niezalezna od Kontroli
// pobran/wgrywania powyzej (patrz downloads:statusGwarant w main.js).
let gwarantReportAccountsCache = [];
let gwarantDownloadAllButton = null;
let gwarantDownloadAllStatusElement = null;
let gwarantDownloadAllControlsElement = null;
// Zakladka platformy aktywna w widoku kont (Uber/Bolt/FreeNow/BoltFood/PartnerTax) -
// trzymana poza render(), zeby przetrwac ponowne wywolania render() (np. po Zapisz/Usun/
// Pobierz teraz) i partner nie wracal za kazdym razem do pierwszej zakladki.
let activePlatformId = null;

// Nadrzedny widok (Konta / Aktualizacje) - osobny od activePlatformId, bo "Aktualizacje"
// to nie platforma z kontami, tylko niezalezna sekcja przelaczana obok calego
// dotychczasowego UI (patrz renderMainTabs).
let activeMainView = 'accounts';
let updateStatusTextElement = null;
let updateVersionElement = null;
let checkUpdateButton = null;
let installUpdateButton = null;
let latestUpdateState = { state: 'idle', message: '' };

// Znacznik uzywany przez glowny proces (patrz loginHelpers.js) do oznaczenia
// jedynego momentu, w ktorym partner moze bezpiecznie recznie kliknac w oknie
// przegladarki (uzupelnienie kodu 2FA) - poza tym momentem automat steruje ta sama
// strona i reczne klikanie moze z nim kolidowac.
const SAFE_TO_HELP_MARKER = '[MOŻESZ POMOC]';

function applyStatusMessage(el, message) {
  if (!el) return;
  const isSafeToHelp = message.startsWith(SAFE_TO_HELP_MARKER);
  el.textContent = isSafeToHelp ? message.slice(SAFE_TO_HELP_MARKER.length).trim() : message;
  el.classList.toggle('run-status--safe-to-help', isSafeToHelp);
}

// Konta, ktorych ostatnie pobranie w tej sesji sie nie udalo/zostalo przerwane - na
// czerwono w Kontroli pobran, dopoki nie pojawi sie plik (pobrany albo reczny).
const failedKeys = new Set();

const ACCEPT_DOWNLOADS_KEY = 'acceptEachDownload';
const ACCEPT_GWARANT_DOWNLOADS_KEY = 'acceptEachGwarantDownload';
const ACCEPT_UPLOADS_KEY = 'acceptEachUpload';
const ACCEPT_GWARANT_UPLOADS_KEY = 'acceptEachGwarantUpload';

function readToggle(storageKey) {
  try {
    return localStorage.getItem(storageKey) !== 'false';
  } catch {
    return true;
  }
}

function buildAcceptToggle(storageKey) {
  const label = document.createElement('label');
  label.className = 'accept-toggle';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = readToggle(storageKey);
  input.onchange = () => {
    try {
      localStorage.setItem(storageKey, String(input.checked));
    } catch {
      // Brak dostepu do localStorage - zostaje domyslna wartosc (WLACZONE).
    }
  };
  label.append(input, ' Akceptuj kazdy plik');
  return label;
}

const BETWEEN_ACCOUNTS_MIN_MS = 5000;
const BETWEEN_ACCOUNTS_MAX_MS = 5000;
// Konto aktualnie pobierane przez "Pobierz wszystkie" i flaga "Zatrzymaj wszystko".
let bulkRun = null;

/**
 * Panel decyzji nad cala aplikacja (klient, 2026-10-12: akceptacja kazdego pliku, pytanie
 * o reczny plik po bledzie). Zwraca id wybranej akcji. Akcja z keepOpen (np. "Pokaz plik")
 * wykonuje onClick i zostawia panel otwarty.
 */
function askDecision({ title, message, tone = 'info', actions, overlayClass = '', content = null }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = `decision-overlay ${overlayClass}`.trim();
    const box = document.createElement('div');
    box.className = `decision-box decision-box--${tone}`;
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');

    const heading = document.createElement('h3');
    heading.textContent = title;
    const text = document.createElement('p');
    text.className = 'decision-message';
    text.textContent = message;

    const row = document.createElement('div');
    row.className = 'decision-actions';
    for (const action of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = action.className || 'btn-secondary';
      btn.textContent = action.label;
      btn.onclick = async () => {
        if (action.keepOpen) {
          await action.onClick?.();
          return;
        }
        overlay.remove();
        resolve(action.id);
      };
      row.appendChild(btn);
    }

    box.append(heading, text);
    if (content) box.appendChild(content);
    box.appendChild(row);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    (content && content.matches('select, input') ? content : row.querySelector('button'))?.focus();
  });
}

async function refreshChecklists() {
  await renderChecklistSection();
  await refreshGwarantChecklist();
}

/**
 * Reczny plik dla konta: wybor pliku -> walidacja w main -> przy niezgodnosci pytanie
 * "Uzyj mimo to / Wybierz inny plik". Zwraca true, gdy plik zostal dodany.
 */
async function attachManualFileFlow(item) {
  const attach = async (options) => {
    try {
      return await window.api.attachManualFile(item.platformId, item.accountId, options);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  };
  let result = await attach({});
  for (;;) {
    if (result.canceled) return false;
    if (result.ok) {
      failedKeys.delete(`${item.platformId}:${item.accountId}`);
      await refreshChecklists();
      return true;
    }
    if (!result.needsConfirm) {
      await askDecision({ title: 'Nie udalo sie dodac pliku', message: result.error || 'Nieznany blad', tone: 'danger', actions: [{ id: 'ok', label: 'OK' }] });
      return false;
    }
    const choice = await askDecision({
      title: `Plik nie pasuje do konta ${item.platformLabel} - ${item.label || item.accountId}`,
      message: result.warning,
      tone: 'warning',
      actions: [
        { id: 'force', label: 'Uzyj mimo to', className: 'btn-run' },
        { id: 'other', label: 'Wybierz inny plik' },
        { id: 'cancel', label: 'Anuluj' },
      ],
    });
    if (choice === 'force') {
      result = await attach({ filePath: result.filePath, force: true });
    } else if (choice === 'other') {
      result = await attach({});
    } else {
      return false;
    }
  }
}

window.api.onSyncStatus(({ platformId, accountId, message }) => {
  const el = statusElements.get(`${platformId}:${accountId}`);
  applyStatusMessage(el, message);
});

window.api.onUploadStatus(({ message }) => {
  applyStatusMessage(uploadStatusElement, message);
});

// Akceptacja po kazdym wgranym pliku (przelacznik w sekcji wgrywania) - main czeka na
// odpowiedz, okno admina zostaje otwarte, wiec partner moze sprawdzic wiersz rozliczenia.
window.api.onUploadConfirm(async ({ index, total, platformId, accountId, fileName }) => {
  const item = [...reportAccountsCache, ...gwarantReportAccountsCache].find((a) => a.platformId === platformId && a.accountId === accountId);
  const name = item ? `${item.platformLabel} - ${item.label || accountId}` : platformId;
  const choice = await askDecision({
    overlayClass: 'decision-overlay--upload',
    title: `Wgrano ${index + 1}/${total}: ${name}`,
    message: `${fileName}\n\nSprawdz wiersz w oknie PartnerTax admin i zdecyduj, czy wgrywac dalej.`,
    actions: [
      { id: 'continue', label: 'Dalej', className: 'btn-run' },
      { id: 'stop', label: 'Zatrzymaj', className: 'btn-delete' },
    ],
  });
  await window.api.replyUploadConfirm(choice);
});

window.api.onDeleteStatus(({ message }) => {
  applyStatusMessage(deleteStatusElement, message);
});

window.api.onUpdateStatus((payload) => {
  latestUpdateState = payload;
  applyUpdateState();
});

function applyUpdateState() {
  if (!updateStatusTextElement) return;
  updateStatusTextElement.textContent = latestUpdateState.message || '';
  if (checkUpdateButton) {
    checkUpdateButton.disabled = latestUpdateState.state === 'checking' || latestUpdateState.state === 'downloading';
  }
  if (installUpdateButton) {
    installUpdateButton.style.display = latestUpdateState.state === 'downloaded' ? '' : 'none';
  }
}

function sortByKeyOrder(items, orderedKeys) {
  const rank = new Map(orderedKeys.map((key, index) => [key, index]));
  const rankOf = (item) => rank.get(`${item.platformId}:${item.accountId}`) ?? orderedKeys.length;
  items.sort((a, b) => rankOf(a) - rankOf(b));
}

async function render() {
  CONFIG = await window.api.getPlatformsConfig();

  reportAccountsCache = [];
  gwarantReportAccountsCache = [];
  statusElements.clear();
  runButtons.clear();

  // Budujemy WSZYSTKIE sekcje platform (z await na listAccounts) do tablicy PRZED
  // dotknieciem #platform-list. Wczesniej kod najpierw czyscil kontener
  // (innerHTML = ''), a dopiero potem odtwarzal sekcje jedna po drugiej - w tej
  // przerwie strona byla chwilowo pusta, wiec przegladarka zerowala scroll (bo nie mial
  // juz czego przewijac) i nie wracal on na miejsce po odtworzeniu tresci (zgloszone
  // przez klienta jako "jak dodaje nowe konto to przewija na sama gore"). Podmiana
  // calego kontenera w jednym, synchronicznym kroku (bez await pomiedzy czyszczeniem a
  // wypelnieniem) eliminuje ta przerwe.
  const platformSections = [];
  for (const platform of CONFIG.platforms) {
    const accounts = await window.api.listAccounts(platform.id, 'default');
    if (platform.report) {
      for (const account of accounts) {
        reportAccountsCache.push({
          platformId: platform.id,
          platformLabel: platform.label,
          accountId: account.accountId,
          label: account.label,
        });
      }
    }
    platformSections.push({ platform, section: await renderPlatformSection(platform, accounts) });
  }

  // Podsekcje zakladki Gwarant - po jednej na platforme z co najmniej jednym zdublowanym
  // kontem (grupa 'gwarant'). PartnerTax admin (multiAccount: false) nie ma kont do
  // dublowania, wiec go pomijamy.
  const gwarantSubsections = [];
  for (const platform of CONFIG.platforms) {
    if (!platform.multiAccount) continue;
    const accounts = await window.api.listAccounts(platform.id, 'gwarant');
    if (accounts.length === 0) continue;
    if (platform.report) {
      for (const account of accounts) {
        gwarantReportAccountsCache.push({
          platformId: platform.id,
          platformLabel: platform.label,
          accountId: account.accountId,
          label: account.label,
        });
      }
    }
    gwarantSubsections.push({
      platform,
      section: await renderPlatformSection(platform, accounts, { showAddButton: false, allowGuarantorButton: false }),
    });
  }

  // "Kontrola pobran" i "Pobierz wszystkie" ida w kolejnosci ostatniego zamknietego
  // rozliczenia klienta (firma -> miasto -> platforma, patrz src/main/settlementOrder.js),
  // nie pogrupowane po platformie jak zakladki.
  sortByKeyOrder(reportAccountsCache, await window.api.getReportOrder('default'));
  sortByKeyOrder(gwarantReportAccountsCache, await window.api.getReportOrder('gwarant'));

  const tabIds = [...CONFIG.platforms.map((p) => p.id), 'gwarant'];
  if (!activePlatformId || !tabIds.includes(activePlatformId)) {
    activePlatformId = CONFIG.platforms[0]?.id || null;
  }

  const container = document.getElementById('platform-list');
  container.innerHTML = '';
  container.appendChild(renderPlatformTabs([
    ...CONFIG.platforms.map((p) => ({ id: p.id, label: p.label })),
    { id: 'gwarant', label: 'Gwarant' },
  ]));
  for (const { platform, section } of platformSections) {
    section.dataset.platformId = platform.id;
    section.style.display = platform.id === activePlatformId ? '' : 'none';
    container.appendChild(section);
  }

  const gwarantContainer = await renderGwarantSection(gwarantSubsections);
  gwarantContainer.style.display = activePlatformId === 'gwarant' ? '' : 'none';
  container.appendChild(gwarantContainer);

  await renderChecklistSection();
  renderUploadSection();
  renderDeleteSection();
  renderSessionTransferSection();
}

/**
 * Przycisk motywu ciemny/jasny w naglowku. Sama logika (zapis wyboru, data-theme na <html>)
 * siedzi w theme.js, ladowanym w <head>; tu tylko ikona (ksiezyc w jasnym, slonce w
 * ciemnym - pokazuje motyw, na jaki przelaczy klikniecie) i etykieta.
 */
function setupThemeToggle() {
  const button = document.getElementById('theme-toggle');
  const sun = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const moon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';

  const refresh = () => {
    const isLight = window.themeToggle.current() === 'light';
    button.innerHTML = isLight ? moon : sun;
    const label = isLight ? 'Przelacz na tryb ciemny' : 'Przelacz na tryb jasny';
    button.title = label;
    button.setAttribute('aria-label', label);
  };

  button.onclick = () => {
    window.themeToggle.toggle();
    refresh();
  };
  // Zmiana motywu systemu (gdy nic nie wybrano recznie) tez zmienia data-theme.
  new MutationObserver(refresh).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  refresh();
}

/**
 * Nadrzedny pasek zakladek "Konta" / "Aktualizacje" - przelacza widocznosc calego
 * dotychczasowego UI (#platform-list, budowany przez render()) i nowej, niezaleznej
 * sekcji aktualizacji (#updates-view, patrz renderUpdatesSection). W przeciwienstwie do
 * renderPlatformTabs ten pasek buduje sie raz przy starcie apki (nie przy kazdym render()),
 * bo nie zalezy od CONFIG/kont.
 */
function renderMainTabs() {
  const tabBar = document.getElementById('main-tabs');
  tabBar.innerHTML = '';
  tabBar.className = 'platform-tabs';

  const tabs = [
    { id: 'accounts', label: 'Konta' },
    { id: 'updates', label: 'Aktualizacje' },
  ];

  for (const tab of tabs) {
    const tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.className = 'platform-tab' + (tab.id === activeMainView ? ' active' : '');
    tabBtn.textContent = tab.label;
    tabBtn.onclick = () => {
      activeMainView = tab.id;
      for (const btn of tabBar.querySelectorAll('.platform-tab')) {
        btn.classList.toggle('active', btn === tabBtn);
      }
      document.getElementById('platform-list').style.display = tab.id === 'accounts' ? '' : 'none';
      document.getElementById('updates-view').style.display = tab.id === 'updates' ? '' : 'none';
    };
    tabBar.appendChild(tabBtn);
  }
}

/**
 * Zakladka "Aktualizacje": biezaca wersja apki, status ostatniego sprawdzenia
 * (przekazywany na zywo z autoUpdatera w main.js - patrz onUpdateStatus wyzej) i dwa
 * przyciski - reczne sprawdzenie oraz instalacja juz pobranej aktualizacji. Buduje sie raz
 * przy starcie, bez zaleznosci od CONFIG/kont, wiec nie jest czescia render().
 */
async function renderUpdatesSection() {
  const container = document.getElementById('updates-view');
  container.innerHTML = '';

  const section = document.createElement('section');
  section.className = 'platform-section';

  const header = document.createElement('h2');
  header.textContent = 'Aktualizacje';
  section.appendChild(header);

  const card = document.createElement('div');
  card.className = 'platform-card';

  updateVersionElement = document.createElement('p');
  updateVersionElement.className = 'platform-note';
  updateVersionElement.textContent = `Zainstalowana wersja: ${await window.api.getAppVersion()}`;
  card.appendChild(updateVersionElement);

  const runRow = document.createElement('div');
  runRow.className = 'run-row';

  checkUpdateButton = document.createElement('button');
  checkUpdateButton.className = 'btn-secondary';
  checkUpdateButton.textContent = 'Sprawdz teraz';
  checkUpdateButton.onclick = async () => {
    const result = await window.api.checkForUpdate();
    if (!result.ok) {
      latestUpdateState = { state: 'error', message: result.error };
      applyUpdateState();
    }
  };
  runRow.appendChild(checkUpdateButton);

  installUpdateButton = document.createElement('button');
  installUpdateButton.className = 'btn-run';
  installUpdateButton.textContent = 'Zainstaluj teraz';
  installUpdateButton.style.display = 'none';
  installUpdateButton.onclick = () => window.api.installUpdate();
  runRow.appendChild(installUpdateButton);

  updateStatusTextElement = document.createElement('span');
  updateStatusTextElement.className = 'run-status';
  runRow.appendChild(updateStatusTextElement);

  card.appendChild(runRow);
  section.appendChild(card);
  container.appendChild(section);

  applyUpdateState();
}

/**
 * Pasek zakladek jedna na platforme (Uber/Bolt/FreeNow/BoltFood/PartnerTax) nad lista
 * kont - przelaczanie to czyste pokazywanie/ukrywanie juz zbudowanych sekcji (display),
 * bez ponownego pobierania danych czy wywolywania render() - natychmiastowe, bez
 * przeladowania czy skoku scrolla. Sekcje globalne (Kontrola pobran, wgrywanie/usuwanie
 * w PartnerTax) NIE naleza do zadnej zakladki - zostaja zawsze widoczne ponizej.
 */
function renderPlatformTabs(platforms) {
  const tabBar = document.createElement('div');
  tabBar.className = 'platform-tabs';

  for (const platform of platforms) {
    const tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.className = 'platform-tab' + (platform.id === activePlatformId ? ' active' : '');
    tabBtn.textContent = platform.label;
    tabBtn.onclick = () => {
      activePlatformId = platform.id;
      for (const btn of tabBar.querySelectorAll('.platform-tab')) {
        btn.classList.toggle('active', btn === tabBtn);
      }
      for (const sectionEl of document.querySelectorAll('#platform-list [data-platform-id]')) {
        sectionEl.style.display = sectionEl.dataset.platformId === platform.id ? '' : 'none';
      }
    };
    tabBar.appendChild(tabBtn);
  }

  return tabBar;
}

/**
 * Wstawia sekcje o danym id w odpowiednim miejscu: podmienia istniejacy element,
 * a jesli go nie ma - wstawia przed sekcja uploadu (o ile juz istnieje w DOM), zeby
 * kolejnosc sekcji zostala zachowana przy czesciowych odswiezeniach (np. po pobraniu
 * pojedynczego raportu, bez przebudowy calego widoku i utraty niezapisanych danych).
 */
function appendOrReplaceSection(section) {
  const existing = document.getElementById(section.id);
  if (existing) {
    existing.replaceWith(section);
    return;
  }
  const uploadSection = document.getElementById('upload-section');
  if (uploadSection) {
    uploadSection.before(section);
  } else {
    document.getElementById('platform-list').appendChild(section);
  }
}

/**
 * Warstwa kontrolna: lista wszystkich skonfigurowanych kont Uber/Bolt/FreeNow z
 * checkboxem, ktory zaznacza sie automatycznie na podstawie faktycznego stanu pobrania
 * w biezacej sesji aplikacji (main.js -> lastDownloads), nie da sie go zaznaczyc recznie -
 * ma to byc realna weryfikacja "czy wszystko sie pobralo", nie tylko notatka.
 */
/**
 * Wiersz z przyciskami hurtowej zmiany okresu ("Wszystkie konta: tydzien poprzedni /
 * biezacy") - dla kont z grupy `group` ('default' w Kontroli pobran, 'gwarant' w zakladce
 * Gwarant). Po zmianie przebudowuje widok (render), zeby karty kont pokazaly nowy okres, i
 * wstawia komunikat do NOWEGO wiersza (stary jest wtedy odlaczony od DOM).
 */
function buildBulkPeriodModeRow(group) {
  const row = document.createElement('div');
  row.className = 'run-row';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'run-status';
  statusSpan.dataset.bulkPeriodStatus = group;

  const modes = [
    { id: 'previous_week', label: 'Wszystkie konta: tydzien poprzedni' },
    { id: 'current_week', label: 'Wszystkie konta: tydzien biezacy' },
  ];
  const buttons = modes.map(({ id, label }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-secondary';
    btn.textContent = label;
    btn.onclick = async () => {
      const modeLabel = label.replace('Wszystkie konta: ', '');
      if (!window.confirm(`Ustawic okres "${modeLabel}" na WSZYSTKICH kontach${group === 'gwarant' ? ' w zakladce Gwarant' : ''}? Konta z zakresem niestandardowym tez zostana zmienione.`)) {
        return;
      }
      for (const b of buttons) b.disabled = true;
      statusSpan.textContent = 'Zmieniam okres...';
      const result = await window.api.setPeriodModeForAll(id, group);
      if (!result.ok) {
        for (const b of buttons) b.disabled = false;
        statusSpan.textContent = `Blad: ${result.error}`;
        return;
      }
      await render();
      const refreshed = document.querySelector(`[data-bulk-period-status="${group}"]`);
      if (refreshed) refreshed.textContent = `Ustawiono "${modeLabel}" na ${result.count} kontach.`;
    };
    return btn;
  });

  for (const btn of buttons) row.appendChild(btn);
  row.appendChild(statusSpan);
  return row;
}

/**
 * Wiersz do sprawdzenia pobranych plikow przed wgraniem do PartnerTax - klient poprosil o
 * latwy sposob podejrzenia tego, co sie faktycznie pobralo. "Pokaz folder" otwiera od razu
 * folder z plikami w Finderze/Eksploratorze (najszybsze, dziala nawet bez niczego
 * pobranego - pokazuje pusty/starszy folder). "Eksportuj ZIP" pakuje WSZYSTKIE aktualnie
 * pobrane pliki (ta sama lista co przy wgrywaniu do PartnerTax) w jedno archiwum do
 * zapisania gdziekolwiek (np. do przeslania dalej) - wymaga co najmniej jednego pobrania.
 */
function buildDownloadsCheckRow(downloadsCount) {
  const row = document.createElement('div');
  row.className = 'run-row';

  const showFolderBtn = document.createElement('button');
  showFolderBtn.type = 'button';
  showFolderBtn.className = 'btn-secondary';
  showFolderBtn.textContent = 'Pokaz folder pobranych plikow';
  showFolderBtn.onclick = () => window.api.showDownloadsFolder();

  const exportZipBtn = document.createElement('button');
  exportZipBtn.type = 'button';
  exportZipBtn.className = 'btn-secondary';
  exportZipBtn.textContent = 'Eksportuj ZIP';
  exportZipBtn.disabled = downloadsCount === 0;

  const statusSpan = document.createElement('span');
  statusSpan.className = 'run-status';

  exportZipBtn.onclick = async () => {
    exportZipBtn.disabled = true;
    statusSpan.textContent = 'Pakuje do ZIP...';
    const result = await window.api.exportDownloadsZip();
    exportZipBtn.disabled = false;
    if (result.canceled) {
      statusSpan.textContent = '';
    } else if (!result.ok) {
      statusSpan.textContent = `Blad: ${result.error}`;
    } else {
      statusSpan.textContent = `Zapisano ZIP (${result.count} plik(ow)): ${result.filePath}`;
    }
  };

  row.appendChild(showFolderBtn);
  row.appendChild(exportZipBtn);
  row.appendChild(buildClearListButton('default', downloadsCount, statusSpan));
  row.appendChild(statusSpan);
  return row;
}

/**
 * "Nowe rozliczenie (wyczysc liste)" - czysci liste Kontroli pobran (`source`: 'default'
 * albo 'gwarant') przed kolejnym tygodniem; pliki na dysku zostaja. Bez tego wiersze z
 * poprzedniego tygodnia mialy zielony checkbox i nie bylo widac, ktoremu kontu brakuje
 * nowego pliku.
 */
function buildClearListButton(source, downloadsCount, statusSpan) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-secondary';
  btn.textContent = 'Nowe rozliczenie (wyczysc liste)';
  btn.title = 'Czysci liste pobranych plikow przed kolejnym tygodniem - pliki na dysku zostaja';
  btn.disabled = downloadsCount === 0;
  btn.onclick = async () => {
    if (bulkRun) {
      await askDecision({ title: 'Trwa pobieranie', message: 'Poczekaj na koniec pobierania albo je zatrzymaj.', tone: 'warning', actions: [{ id: 'ok', label: 'OK' }] });
      return;
    }
    const choice = await askDecision({
      title: 'Zaczac nowe rozliczenie?',
      message:
        `Lista ${source === 'gwarant' ? 'Kontroli pobran (Gwarant)' : 'Kontroli pobran'} zostanie wyczyszczona - wszystkie konta beda "nie pobrano".\n\n` +
        'Pliki zostaja na dysku (Pokaz folder pobranych plikow). Potem ustaw okres i kliknij "Pobierz wszystkie".',
      tone: 'warning',
      actions: [
        { id: 'clear', label: 'Wyczysc liste', className: 'btn-run' },
        { id: 'cancel', label: 'Anuluj' },
      ],
    });
    if (choice !== 'clear') return;
    const result = await window.api.clearDownloads(source);
    if (!result.ok) {
      statusSpan.textContent = `Blad: ${result.error}`;
      return;
    }
    for (const item of source === 'gwarant' ? gwarantReportAccountsCache : reportAccountsCache) {
      failedKeys.delete(`${item.platformId}:${item.accountId}`);
    }
    await refreshChecklists();
  };
  return btn;
}

/**
 * Wiersz Kontroli pobran (wspolny dla domyslnej i Gwaranta). Nazwa pliku jest klikalna -
 * pokazuje plik w Finderze/Eksploratorze (klient chce moc wrocic do dowolnego pliku i go
 * sprawdzic); "Wgraj wlasny plik" podmienia/dodaje plik tego konta recznie.
 */
function buildChecklistRow(item, entry) {
  const key = `${item.platformId}:${item.accountId}`;
  const row = document.createElement('div');
  row.className = 'checklist-item' + (entry ? ' checked' : '') + (!entry && failedKeys.has(key) ? ' failed' : '');

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = Boolean(entry);
  checkbox.disabled = true;
  row.appendChild(checkbox);

  const accountLabel = item.label || item.accountId;
  if (entry) {
    const fileName = entry.filePath.split(/[\\/]/).pop();
    const time = new Date(entry.downloadedAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'checklist-file-link';
    link.title = 'Pokaz plik w folderze';
    const uploadedTime = entry.uploadedAt
      ? new Date(entry.uploadedAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })
      : null;
    link.textContent = `${item.platformLabel} - ${accountLabel}: ${fileName} (${time})${entry.manual ? ' (recznie)' : ''}${entry.recovered ? ' (odtworzone z folderu)' : ''}${uploadedTime ? ` - wgrano do PartnerTax (${uploadedTime})` : ''}`;
    link.onclick = async () => {
      const result = await window.api.showDownloadedFile(entry.filePath);
      if (!result.ok) await askDecision({ title: 'Nie mozna pokazac pliku', message: result.error, tone: 'danger', actions: [{ id: 'ok', label: 'OK' }] });
    };
    row.appendChild(link);
  } else {
    const text = document.createElement('span');
    text.textContent = `${item.platformLabel} - ${accountLabel}: ${failedKeys.has(key) ? 'blad - wymaga pliku' : 'nie pobrano'}`;
    row.appendChild(text);
  }

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'btn-secondary';
  editBtn.textContent = 'Wgraj wlasny plik';
  editBtn.onclick = async () => {
    if (bulkRun?.currentKey === key) {
      await askDecision({
        title: 'Konto jest pobierane',
        message: "To konto jest wlasnie pobierane - poczekaj na wynik albo uzyj 'Przerwij to konto'.",
        tone: 'warning',
        actions: [{ id: 'ok', label: 'OK' }],
      });
      return;
    }
    await attachManualFileFlow(item);
  };
  row.appendChild(editBtn);

  return row;
}

async function renderChecklistSection() {
  const downloads = await window.api.getDownloadsStatus();
  const downloadedMap = new Map(downloads.map((d) => [`${d.platformId}:${d.accountId}`, d]));

  const section = document.createElement('section');
  section.id = 'checklist-section';
  section.className = 'platform-section';

  const header = document.createElement('h2');
  header.textContent = 'Kontrola pobran';
  section.appendChild(header);

  const note = document.createElement('p');
  note.className = 'platform-note';
  note.textContent = 'Checkbox zaznacza sie sam po pobraniu pliku (lista zostaje po restarcie i aktualizacji programu). Klik w nazwe pliku pokazuje go w folderze; "Wgraj wlasny plik" podmienia plik konta na wybrany recznie.';
  section.appendChild(note);

  if (reportAccountsCache.length > 0) {
    const runRow = document.createElement('div');
    runRow.className = 'run-row';

    const runBtn = document.createElement('button');
    runBtn.className = 'btn-run';
    runBtn.textContent = 'Pobierz wszystkie';
    downloadAllButton = runBtn;

    const statusSpan = document.createElement('span');
    statusSpan.className = 'run-status';
    downloadAllStatusElement = statusSpan;

    const controls = document.createElement('span');
    controls.className = 'run-controls';
    downloadAllControlsElement = controls;
    if (bulkRun) {
      runBtn.disabled = true;
      if (bulkRun.section === 'default') controls.append(bulkRun.abortBtn, bulkRun.stopAllBtn);
    }

    const startRun = (items) =>
      runAllDownloadsWithReview({
        items,
        section: 'default',
        getRunButton: () => downloadAllButton,
        getStatusEl: () => downloadAllStatusElement,
        getControlsEl: () => downloadAllControlsElement,
        toggleKey: ACCEPT_DOWNLOADS_KEY,
      });
    runBtn.onclick = () => startRun(reportAccountsCache);

    runRow.appendChild(runBtn);
    const finishBtn = buildFinishButton(reportAccountsCache, downloadedMap, startRun);
    if (finishBtn) runRow.appendChild(finishBtn);
    runRow.appendChild(buildAcceptToggle(ACCEPT_DOWNLOADS_KEY));
    runRow.appendChild(controls);
    runRow.appendChild(statusSpan);
    section.appendChild(runRow);
    section.appendChild(buildBulkPeriodModeRow('default'));
  }

  section.appendChild(buildDownloadsCheckRow(downloads.length));

  if (reportAccountsCache.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'platform-note';
    empty.textContent = 'Brak skonfigurowanych kont.';
    section.appendChild(empty);
  } else {
    const list = document.createElement('div');
    list.className = 'checklist-list';

    for (const item of reportAccountsCache) {
      list.appendChild(buildChecklistRow(item, downloadedMap.get(`${item.platformId}:${item.accountId}`)));
    }
    section.appendChild(list);
  }

  appendOrReplaceSection(section);
}

/**
 * "Dokoncz pobieranie (N)" (klient, 2026-10-13): ta sama petla co "Pobierz wszystkie", ale
 * tylko po kontach bez pliku w tej sesji - zostawionych po "Zatrzymaj wszystko",
 * pominietych i z bledem. Konta z plikiem (pobranym albo recznym) sa pomijane. Pokazywany
 * tylko, gdy czesc kont ma juz plik - przy zadnym pobranym dublowalby "Pobierz wszystkie".
 */
function buildFinishButton(items, downloadedMap, startRun) {
  const missing = items.filter((item) => !downloadedMap.has(`${item.platformId}:${item.accountId}`));
  if (missing.length === 0 || missing.length === items.length) return null;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-secondary';
  btn.textContent = `Dokoncz pobieranie (${missing.length})`;
  btn.disabled = Boolean(bulkRun);
  btn.onclick = () => {
    btn.disabled = true;
    startRun(missing);
  };
  return btn;
}

function waitBetweenAccounts(getStatusEl, run) {
  const totalMs = BETWEEN_ACCOUNTS_MIN_MS + Math.random() * (BETWEEN_ACCOUNTS_MAX_MS - BETWEEN_ACCOUNTS_MIN_MS);
  const endAt = Date.now() + totalMs;
  return new Promise((resolve) => {
    const tick = () => {
      const left = Math.ceil((endAt - Date.now()) / 1000);
      if (run.stopRequested || left <= 0) return resolve();
      const statusEl = getStatusEl();
      if (statusEl) statusEl.textContent = `Nastepne konto za ${left} s...`;
      setTimeout(tick, 250);
    };
    tick();
  });
}

/**
 * Pyta w petli, dopoki decyzja nie jest ostateczna: wybor "manual" z anulowanym oknem
 * wyboru pliku wraca do tego samego panelu (zamiast np. pobierac konto drugi raz).
 */
async function askUntilSettled(item, panel) {
  for (;;) {
    const choice = await askDecision(panel);
    if (choice !== 'manual') return choice;
    if (await attachManualFileFlow(item)) return 'manual';
  }
}

/**
 * "Pobierz wszystkie" (klient, 2026-10-12): po kazdym pliku opcjonalna akceptacja, po
 * bledzie/przerwaniu ZAWSZE pytanie (reczny plik / ponow / pomin), przerwa 8-15 s miedzy
 * kontami, "Przerwij to konto" i "Zatrzymaj wszystko" przez caly czas.
 */
async function runAllDownloadsWithReview({ items, section, getRunButton, getStatusEl, getControlsEl, toggleKey }) {
  if (items.length === 0 || bulkRun) return;
  const run = { stopRequested: false, currentKey: null, section, abortBtn: null, stopAllBtn: null };
  bulkRun = run;

  const abortBtn = document.createElement('button');
  abortBtn.type = 'button';
  abortBtn.className = 'btn-delete';
  abortBtn.textContent = 'Przerwij to konto';
  abortBtn.disabled = true;
  abortBtn.onclick = () => {
    if (!run.currentKey) return;
    const key = run.currentKey;
    const [platformId, accountId] = key.split(':');
    abortBtn.disabled = true;
    window.api.abortSync(platformId, accountId)
      .then((r) => { if (!r?.ok && run.currentKey === key) abortBtn.disabled = false; })
      .catch(() => { if (run.currentKey === key) abortBtn.disabled = false; });
  };
  const stopAllBtn = document.createElement('button');
  stopAllBtn.type = 'button';
  stopAllBtn.className = 'btn-secondary';
  stopAllBtn.textContent = 'Zatrzymaj wszystko';
  stopAllBtn.onclick = () => {
    run.stopRequested = true;
    stopAllBtn.disabled = true;
  };
  // Przyciski trzymane na biegu: kazda przebudowa checklisty (takze po recznym pliku)
  // dopina je do nowego kontenera (patrz renderChecklistSection/renderGwarantChecklist).
  run.abortBtn = abortBtn;
  run.stopAllBtn = stopAllBtn;

  const lockUi = () => {
    getRunButton()?.setAttribute('disabled', '');
    for (const btn of runButtons.values()) btn.disabled = true;
    getControlsEl()?.append(abortBtn, stopAllBtn);
  };
  const setStatus = (text) => {
    const el = getStatusEl();
    if (el) el.textContent = text;
  };

  lockUi();
  let doneCount = 0;
  try {
    for (let i = 0; i < items.length && !run.stopRequested; i += 1) {
      const item = items[i];
      const key = `${item.platformId}:${item.accountId}`;
      const accountName = `${item.platformLabel} - ${item.label || item.accountId}`;
      if (i > 0) await waitBetweenAccounts(getStatusEl, run);
      if (run.stopRequested) break;

      for (;;) {
        setStatus(`Pobieram (${i + 1}/${items.length}): ${accountName}...`);
        const statusSpan = statusElements.get(key);
        if (statusSpan) statusSpan.textContent = 'Uruchamiam przegladarke...';
        run.currentKey = key;
        abortBtn.disabled = false;
        const result = await window.api.runSync(item.platformId, item.accountId);
        run.currentKey = null;
        abortBtn.disabled = true;
        if (statusSpan) statusSpan.textContent = result.ok ? `Gotowe: ${result.filePath}` : `Blad: ${result.error}`;

        let choice;
        if (result.ok) {
          failedKeys.delete(key);
          await refreshChecklists();
          if (!readToggle(toggleKey)) break;
          choice = await askUntilSettled(item, {
            title: `Pobrano: ${accountName}`,
            message: result.filePath.split(/[\\/]/).pop(),
            actions: [
              { id: 'show', label: 'Pokaz plik', keepOpen: true, onClick: () => window.api.showDownloadedFile(result.filePath) },
              { id: 'ok', label: 'OK, dalej', className: 'btn-run' },
              { id: 'manual', label: 'Zly plik - wgraj wlasny' },
              { id: 'stop', label: 'Zatrzymaj wszystko', className: 'btn-delete' },
            ],
          });
        } else {
          failedKeys.add(key);
          await refreshChecklists();
          choice = await askUntilSettled(item, {
            title: result.aborted ? `Przerwano: ${accountName}` : `Blad: ${accountName}`,
            message: result.error,
            tone: 'danger',
            actions: [
              { id: 'manual', label: 'Wgraj plik recznie', className: 'btn-run' },
              { id: 'retry', label: 'Sprobuj ponownie' },
              { id: 'skip', label: 'Pomin konto' },
              { id: 'stop', label: 'Zatrzymaj wszystko', className: 'btn-delete' },
            ],
          });
        }
        if (choice === 'retry' && !run.stopRequested) continue;
        if (choice === 'stop') run.stopRequested = true;
        break;
      }
      doneCount += 1;
    }
  } finally {
    bulkRun = null;
    abortBtn.remove();
    stopAllBtn.remove();
    await refreshChecklists();
    for (const btn of runButtons.values()) btn.disabled = false;
  }
  setStatus(
    run.stopRequested
      ? `Zatrzymano po ${doneCount}/${items.length} kontach.`
      : `Gotowe: przetworzono ${doneCount}/${items.length} kont.`
  );
}

/**
 * Zakladka Gwarant: kontener z wlasna checklista pobran i podsekcjami kont (po jednej na
 * platforme pochodzenia), zbudowanymi tymi samymi kartami co zakladki Uber/Bolt/FreeNow/
 * Bolt Food (pelne pola, "Pobierz teraz", edycja, usuniecie) - tylko bez przyciskow
 * "+ Dodaj konto" i "Dodaj do gwaranta" (patrz options w renderPlatformSection/
 * renderAccountCard). Caly kontener ma dataset.platformId = 'gwarant', wiec dziala z
 * istniejacym przelaczaniem widocznosci zakladek w renderPlatformTabs bez zadnych zmian.
 */
async function renderGwarantSection(subsections) {
  const container = document.createElement('div');
  container.id = 'gwarant-section';
  container.dataset.platformId = 'gwarant';

  const header = document.createElement('h2');
  header.textContent = 'Gwarant';
  container.appendChild(header);

  const note = document.createElement('p');
  note.className = 'platform-note';
  note.textContent = 'Konta dodane przyciskiem "Dodaj do gwaranta" na kartach w zakladkach platform - niezalezne kopie (edycja tutaj nie wplywa na oryginalne konto i odwrotnie). Maja wlasna checkliste, "Pobierz teraz" i wgrywanie do PartnerTax ponizej - nie wchodza do Kontroli pobran / Pobierz wszystkie / wgrywania do PartnerTax na dole strony.';
  container.appendChild(note);

  container.appendChild(await renderGwarantChecklist());
  container.appendChild(renderGwarantUploadSection());

  if (subsections.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'platform-note';
    empty.textContent = 'Brak kont w zakladce Gwarant. Dodaj konto przyciskiem "Dodaj do gwaranta" w zakladkach Uber/Bolt/FreeNow/Bolt Food.';
    container.appendChild(empty);
  } else {
    for (const { section } of subsections) {
      container.appendChild(section);
    }
  }

  return container;
}

/**
 * Wgrywanie do PartnerTax plikow z checklisty Gwaranta - ten sam cel co glowny przycisk
 * (pierwsze niezakonczone rozliczenie), ale tylko pliki kont z grupy 'gwarant'. Osobna
 * sekcja (nie w #gwarant-checklist-section), zeby odswiezenie checklisty w trakcie
 * wgrywania nie podmienilo elementu statusu.
 */
function renderGwarantUploadSection() {
  const section = document.createElement('section');
  section.id = 'gwarant-upload-section';
  section.className = 'platform-section';

  const header = document.createElement('h3');
  header.textContent = 'Wgrywanie do PartnerTax (Gwarant)';
  section.appendChild(header);

  section.appendChild(buildUploadRow({
    source: 'gwarant',
    buttonLabel: 'Wgraj do PartnerTax (Gwarant)',
    toggleKey: ACCEPT_GWARANT_UPLOADS_KEY,
    refreshChecklist: refreshGwarantChecklist,
  }));
  return section;
}

/**
 * Checklista pobran wylacznie dla kont z grupy 'gwarant' - stan "pobrano" czyta z osobnej
 * mapy w main.js (downloads:statusGwarant / lastGwarantDownloads), calkowicie niezaleznej
 * od checklisty domyslnej (downloads:status / lastDownloads), zeby pobrania w tej zakladce
 * nigdy nie wplynely na wspolne "Pobierz wszystkie"/wgrywanie do PartnerTax.
 */
async function renderGwarantChecklist() {
  const section = document.createElement('section');
  section.id = 'gwarant-checklist-section';
  section.className = 'platform-section';

  const header = document.createElement('h3');
  header.textContent = 'Kontrola pobran (Gwarant)';
  section.appendChild(header);

  if (gwarantReportAccountsCache.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'platform-note';
    empty.textContent = 'Brak skonfigurowanych kont w zakladce Gwarant.';
    section.appendChild(empty);
    return section;
  }

  const downloads = await window.api.getGwarantDownloadsStatus();
  const downloadedMap = new Map(downloads.map((d) => [`${d.platformId}:${d.accountId}`, d]));

  const runRow = document.createElement('div');
  runRow.className = 'run-row';

  const runBtn = document.createElement('button');
  runBtn.className = 'btn-run';
  runBtn.textContent = 'Pobierz wszystkie (Gwarant)';
  gwarantDownloadAllButton = runBtn;

  const statusSpan = document.createElement('span');
  statusSpan.className = 'run-status';
  gwarantDownloadAllStatusElement = statusSpan;

  const controls = document.createElement('span');
  controls.className = 'run-controls';
  gwarantDownloadAllControlsElement = controls;
  if (bulkRun) {
    runBtn.disabled = true;
    if (bulkRun.section === 'gwarant') controls.append(bulkRun.abortBtn, bulkRun.stopAllBtn);
  }

  const startRun = (items) =>
    runAllDownloadsWithReview({
      items,
      section: 'gwarant',
      getRunButton: () => gwarantDownloadAllButton,
      getStatusEl: () => gwarantDownloadAllStatusElement,
      getControlsEl: () => gwarantDownloadAllControlsElement,
      toggleKey: ACCEPT_GWARANT_DOWNLOADS_KEY,
    });
  runBtn.onclick = () => startRun(gwarantReportAccountsCache);

  runRow.appendChild(runBtn);
  const finishBtn = buildFinishButton(gwarantReportAccountsCache, downloadedMap, startRun);
  if (finishBtn) runRow.appendChild(finishBtn);
  runRow.appendChild(buildAcceptToggle(ACCEPT_GWARANT_DOWNLOADS_KEY));
  runRow.appendChild(controls);
  runRow.appendChild(statusSpan);
  section.appendChild(runRow);
  section.appendChild(buildBulkPeriodModeRow('gwarant'));

  const clearRow = document.createElement('div');
  clearRow.className = 'run-row';
  const clearStatus = document.createElement('span');
  clearStatus.className = 'run-status';
  clearRow.appendChild(buildClearListButton('gwarant', downloads.length, clearStatus));
  clearRow.appendChild(clearStatus);
  section.appendChild(clearRow);

  const list = document.createElement('div');
  list.className = 'checklist-list';

  for (const item of gwarantReportAccountsCache) {
    list.appendChild(buildChecklistRow(item, downloadedMap.get(`${item.platformId}:${item.accountId}`)));
  }
  section.appendChild(list);

  return section;
}

/**
 * Podmienia w miejscu tylko checkliste Gwaranta wewnatrz #gwarant-section (bez przebudowy
 * calej zakladki) - analogicznie do renderChecklistSection() w petli runAllDownloadsWithReview.
 */
async function refreshGwarantChecklist() {
  const parent = document.getElementById('gwarant-section');
  if (!parent) return;
  const newSection = await renderGwarantChecklist();
  const existing = document.getElementById('gwarant-checklist-section');
  if (existing) {
    existing.replaceWith(newSection);
  } else {
    parent.insertBefore(newSection, parent.children[2] || null);
  }
}

/**
 * Stan wgrywania trzymany POZA wierszem, bo render() (Zapisz/Usun konta, import sesji, okres
 * dla wszystkich...) przebudowuje sekcje wgrywania od zera. Wczesniej nowy wiersz wygladal
 * na bezczynny w trakcie wgrywania: bez "Zatrzymaj", a klikniecie "Wgraj" dawalo tylko
 * "Blad: Wgrywanie juz trwa." (zgloszenie klienta 2026-11-23). Teraz kazdy nowo zbudowany
 * wiersz pokazuje trwajace wgrywanie, a wynik trafia do aktualnie widocznego wiersza.
 */
const uploadRows = new Map(); // source -> { runBtn, restartBtn, fromBtn, stopBtn, statusSpan }
let uploadInFlightSource = null; // wgrywanie wystartowane z tego okna (czekamy na wynik)
let backgroundUploadWatch = null;

function setUploadRowRunning(ui, running) {
  ui.runBtn.disabled = running;
  ui.restartBtn.disabled = running;
  ui.fromBtn.disabled = running;
  if (running && ui.stopBtn.hidden) ui.stopBtn.disabled = false;
  ui.stopBtn.hidden = !running;
}

function setAllUploadRowsRunning(running) {
  for (const ui of uploadRows.values()) setUploadRowRunning(ui, running);
}

/**
 * Wgrywanie trwa w main, ale w tym oknie nikt nie czeka na jego wynik (np. okno bylo
 * przeladowane) - odpytujemy main, az sie skonczy, i wtedy odblokowujemy przyciski.
 */
function watchBackgroundUpload() {
  if (backgroundUploadWatch || uploadInFlightSource) return;
  backgroundUploadWatch = setInterval(async () => {
    let state;
    try {
      state = await window.api.getUploadState();
    } catch {
      return;
    }
    if (state.running || uploadInFlightSource) return;
    clearInterval(backgroundUploadWatch);
    backgroundUploadWatch = null;
    setAllUploadRowsRunning(false);
    for (const ui of uploadRows.values()) {
      ui.statusSpan.textContent = 'Wgrywanie zakonczone - sprawdz w Kontroli pobran, ktore pliki sa wgrane.';
    }
    await refreshChecklists();
  }, 2000);
}

/**
 * Wiersz "Wgraj do PartnerTax" + "Zacznij od nowa" + "Wgraj od pliku..." + akceptacja +
 * Zatrzymaj + status - wspolny dla sekcji wgrywania na dole strony (source 'default') i
 * zakladki Gwarant (source 'gwarant', pliki z osobnej checklisty Gwaranta). Main pozwala na
 * jedno wgrywanie naraz, wiec komunikaty upload:status trafiaja do statusu wiersza, ktory
 * ostatnio wystartowal.
 */
function buildUploadRow({ source, buttonLabel, toggleKey, refreshChecklist }) {
  const runRow = document.createElement('div');
  runRow.className = 'run-row';

  const runBtn = document.createElement('button');
  runBtn.className = 'btn-run';
  runBtn.textContent = buttonLabel;

  const statusSpan = document.createElement('span');
  statusSpan.className = 'run-status';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'btn-delete';
  stopBtn.textContent = 'Zatrzymaj';
  stopBtn.hidden = true;
  stopBtn.onclick = async () => {
    stopBtn.disabled = true;
    (uploadRows.get(source) || ui).statusSpan.textContent = 'Zatrzymuje po biezacym pliku...';
    await window.api.stopUpload();
  };

  const restartBtn = document.createElement('button');
  restartBtn.type = 'button';
  restartBtn.className = 'btn-secondary';
  restartBtn.textContent = 'Zacznij od nowa';
  restartBtn.title = 'Wgrywa cala liste od 1. pliku, takze pliki juz wgrane';

  const fromBtn = document.createElement('button');
  fromBtn.type = 'button';
  fromBtn.className = 'btn-secondary';
  fromBtn.textContent = 'Wgraj od pliku...';
  fromBtn.title = 'Wybierz plik z listy - automat wgra go razem ze wszystkimi kolejnymi';

  const ui = { runBtn, restartBtn, fromBtn, stopBtn, statusSpan };
  const previous = uploadRows.get(source);
  uploadRows.set(source, ui);
  if (previous) {
    statusSpan.textContent = previous.statusSpan.textContent;
    if (uploadStatusElement === previous.statusSpan) uploadStatusElement = statusSpan;
  }
  if (uploadInFlightSource) {
    setUploadRowRunning(ui, true);
    if (previous && !previous.stopBtn.hidden) stopBtn.disabled = previous.stopBtn.disabled;
  } else {
    // Okno moglo stracic stan (przeladowanie) - pytamy main, czy wgrywanie trwa.
    window.api.getUploadState().then((state) => {
      if (!state.running || uploadInFlightSource || uploadRows.get(source) !== ui) return;
      setUploadRowRunning(ui, true);
      if (state.source === source) {
        uploadStatusElement = statusSpan;
        if (!statusSpan.textContent) statusSpan.textContent = 'Wgrywanie trwa...';
      }
      watchBackgroundUpload();
    }).catch(() => {});
  }

  const startUpload = async (options = {}) => {
    uploadInFlightSource = source;
    setAllUploadRowsRunning(true);
    const startUi = uploadRows.get(source) || ui;
    uploadStatusElement = startUi.statusSpan;
    startUi.statusSpan.textContent = 'Uruchamiam przegladarke...';
    let result;
    try {
      result = await window.api.runUpload({ confirmEach: readToggle(toggleKey), source, ...options });
    } catch (err) {
      result = { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
      uploadInFlightSource = null;
      // Panel akceptacji, ktory moglby zostac otwarty po "Zatrzymaj" z zewnatrz, jest juz
      // nieaktualny.
      document.querySelectorAll('.decision-overlay--upload').forEach((el) => el.remove());
    }
    // Wiersz mogl zostac przebudowany w trakcie (render()) - piszemy do aktualnego.
    const endUi = uploadRows.get(source) || ui;
    if (result.busy) {
      // Wgrywanie trwa juz w tle (np. wystartowane przed przeladowaniem okna) - zamiast
      // samego bledu dajemy "Zatrzymaj" i czekamy na jego koniec.
      setAllUploadRowsRunning(true);
      endUi.statusSpan.textContent = 'Wgrywanie juz trwa w tle - poczekaj na koniec albo kliknij "Zatrzymaj" (zatrzyma po biezacym pliku).';
      watchBackgroundUpload();
      return;
    }
    setAllUploadRowsRunning(false);
    if (result.ok) endUi.statusSpan.textContent = `Gotowe: wgrano ${result.count} plik(ow).`;
    else if (result.stopped) {
      const next = result.nextFile ? ` Nastepny przy wznowieniu: ${result.nextFile.position}/${result.nextFile.total} - ${result.nextFile.fileName}.` : '';
      endUi.statusSpan.textContent = `Zatrzymano: wgrano ${result.count} plik(ow).${next} "${buttonLabel}" dokonczy reszte (juz wgrane sa pomijane), "Wgraj od pliku..." pozwala wybrac inny plik.`;
    }
    else endUi.statusSpan.textContent = `Blad: ${result.error}`;
    await refreshChecklist();
  };

  runBtn.onclick = () => startUpload();
  restartBtn.onclick = async () => {
    const choice = await askDecision({
      title: 'Zaczac wgrywanie od nowa?',
      message:
        'Automat wgra do PartnerTax CALA liste od 1. pliku - takze pliki juz wgrane.\n\n' +
        'Jesli w rozliczeniu sa juz wiersze z tych plikow, najpierw je usun (recznie w adminie albo "usuwanie raportow"), inaczej beda zdublowane.',
      tone: 'warning',
      actions: [
        { id: 'restart', label: 'Zacznij od nowa', className: 'btn-run' },
        { id: 'cancel', label: 'Anuluj' },
      ],
    });
    if (choice === 'restart') await startUpload({ restart: true });
  };

  // "Wgraj od pliku..." (klient, 2026-11-23): wybor pliku, od ktorego wgrywanie ma ruszyc.
  fromBtn.onclick = async () => {
    const showError = (text) => { (uploadRows.get(source) || ui).statusSpan.textContent = `Blad: ${text}`; };
    let files;
    try {
      files = await window.api.listUploadFiles(source);
    } catch (err) {
      showError(err && err.message ? err.message : String(err));
      return;
    }
    if (!files.length) {
      showError('Brak pobranych plikow do wgrania - najpierw pobierz raporty.');
      return;
    }
    const select = document.createElement('select');
    select.className = 'upload-from-select';
    select.style.width = '100%';
    select.style.margin = '8px 0 12px';
    for (const f of files) {
      const option = document.createElement('option');
      option.value = String(f.position);
      option.textContent = `${f.position}/${files.length} - ${f.fileName}${f.uploaded ? '  (wgrano)' : ''}`;
      select.appendChild(option);
    }
    // Domyslnie pierwszy niewgrany - tam, gdzie i tak ruszyloby zwykle wgrywanie.
    select.value = String((files.find((f) => !f.uploaded) || files[0]).position);

    const choice = await askDecision({
      title: 'Od ktorego pliku wgrywac?',
      message:
        'Automat wgra wybrany plik i wszystkie po nim (takze oznaczone "wgrano"). Pliki przed nim pominie.\n\n' +
        'Jesli wiersze z wybranego pliku lub kolejnych sa juz w rozliczeniu, najpierw je usun - inaczej beda zdublowane.',
      tone: 'warning',
      content: select,
      actions: [
        { id: 'start', label: 'Wgraj od tego pliku', className: 'btn-run' },
        { id: 'cancel', label: 'Anuluj' },
      ],
    });
    if (choice === 'start') await startUpload({ startFrom: Number(select.value) });
  };

  runRow.appendChild(runBtn);
  runRow.appendChild(restartBtn);
  runRow.appendChild(fromBtn);
  runRow.appendChild(buildAcceptToggle(toggleKey));
  runRow.appendChild(stopBtn);
  runRow.appendChild(statusSpan);
  return runRow;
}

/**
 * Wgrywanie do PartnerTax admin dziala na plikach ostatnio pobranych w tej samej sesji
 * aplikacji (trzymanych w pamieci procesu main - patrz lastDownloads w main.js), wiec
 * przycisk jest jeden, globalny, nie per-konto: klika sie go po pobraniu raportow
 * Uber/Bolt/FreeNow, a automat sam wgrywa wszystko co ma w pamieci do pierwszego
 * niezakonczonego rozliczenia (Finished = False).
 */
function renderUploadSection() {
  const existing = document.getElementById('upload-section');
  if (existing) existing.remove();

  const section = document.createElement('section');
  section.id = 'upload-section';
  section.className = 'platform-section';

  const header = document.createElement('h2');
  header.textContent = 'PartnerTax Admin - wgrywanie';
  section.appendChild(header);

  const note = document.createElement('p');
  note.className = 'platform-note';
  note.textContent = 'Wgrywa do pierwszego niezakonczonego rozliczenia (Finished = False) wszystkie pobrane pliki z Kontroli pobran, ktore nie sa jeszcze wgrane (Uber/Bolt/FreeNow "Pobierz teraz" powyzej).';
  section.appendChild(note);

  section.appendChild(buildUploadRow({
    source: 'default',
    buttonLabel: 'Wgraj do PartnerTax',
    toggleKey: ACCEPT_UPLOADS_KEY,
    refreshChecklist: renderChecklistSection,
  }));

  document.getElementById('platform-list').appendChild(section);
}

/**
 * Usuwanie raportow z PartnerTax admin - ta sama sciezka co wgrywanie (admin -> settlements
 * -> pierwsze niezakonczone rozliczenie), tylko zamiast dodawac Data source, zaznacza
 * checkbox DELETE na istniejacym wierszu i zapisuje. Usuwa WSZYSTKIE wiersze Uber/Bolt/
 * FreeNow/Bolt Food (nic innego) w jednym uruchomieniu - kazdy wiersz to osobny przejazd
 * sciezki (formularz przeladowuje sie po kazdym zapisie), ale wszystko dzieje sie w jednej
 * sesji przegladarki. Przycisk jest globalny (nie per-konto), jak przy wgrywaniu.
 */
function renderDeleteSection() {
  const existing = document.getElementById('delete-section');
  if (existing) existing.remove();

  const section = document.createElement('section');
  section.id = 'delete-section';
  section.className = 'platform-section';

  const header = document.createElement('h2');
  header.textContent = 'PartnerTax Admin - usuwanie raportow';
  section.appendChild(header);

  const note = document.createElement('p');
  note.className = 'platform-note';
  note.textContent = 'Usuwa z pierwszego niezakonczonego rozliczenia (Finished = False) WSZYSTKIE raporty Uber/Bolt/FreeNow/Bolt Food - nic innego. Kazdy wiersz to osobne zaznaczenie DELETE i zapis ("Save and continue editing"), ale wszystko w jednym uruchomieniu przegladarki.';
  section.appendChild(note);

  const runRow = document.createElement('div');
  runRow.className = 'run-row';

  const runBtn = document.createElement('button');
  runBtn.className = 'btn-delete';
  runBtn.textContent = 'Usun raporty';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'run-status';
  deleteStatusElement = statusSpan;

  runBtn.onclick = async () => {
    runBtn.disabled = true;
    statusSpan.textContent = 'Uruchamiam przegladarke...';
    const result = await window.api.runDeleteReports();
    runBtn.disabled = false;
    if (!result.ok) {
      statusSpan.textContent = `Blad: ${result.error}`;
    } else {
      const diagText = result.diagnostics && result.diagnostics.length > 0
        ? ` | ${result.diagnostics.join(' ; ')}`
        : '';
      statusSpan.textContent = `Gotowe: usunieto ${result.count} raport(ow).${diagText}`;
    }
  };

  runRow.appendChild(runBtn);
  runRow.appendChild(statusSpan);
  section.appendChild(runRow);

  document.getElementById('platform-list').appendChild(section);
}

/**
 * Jeden globalny eksport/import sesji logowania (cookies) dla wszystkich skonfigurowanych
 * kont naraz (Uber/Bolt/FreeNow/BoltFood), zamiast osobnych przyciskow przy kazdym koncie -
 * pozwala po jednorazowym zalogowaniu (przejsciu 2FA) na jednym komputerze przeniesc
 * wszystkie sesje jednym plikiem na inny komputer/system. Dopasowanie przy imporcie idzie
 * po platformId+etykiecie konta (nie po accountId), bo accountId to lokalny UUID, ktory
 * rozjezdza sie miedzy komputerami nawet dla "tego samego" konta.
 */
function renderSessionTransferSection() {
  const existing = document.getElementById('session-transfer-section');
  if (existing) existing.remove();

  const section = document.createElement('section');
  section.id = 'session-transfer-section';
  section.className = 'platform-section';

  const header = document.createElement('h2');
  header.textContent = 'Przenoszenie kont i sesji logowania';
  section.appendChild(header);

  const note = document.createElement('p');
  note.className = 'platform-note';
  note.textContent = 'Zapisuje/wczytuje jednym plikiem PELNA konfiguracje wszystkich kont (Uber/Bolt/FreeNow/Bolt Food: etykieta, login, haslo, orgId, miasto/firma, okres) razem z zalogowanymi sesjami, zeby po przejsciu 2FA raz na jednym komputerze nie trzeba bylo tego powtarzac na kolejnych - import sam zaklada brakujace konta. UWAGA: plik zawiera hasla w jawnym tekscie - traktuj go jak zbior hasel, nie wysylaj otwartym tekstem (mail/czat).';
  section.appendChild(note);

  const runRow = document.createElement('div');
  runRow.className = 'run-row';

  const exportBtn = document.createElement('button');
  exportBtn.className = 'btn-secondary';
  exportBtn.textContent = 'Eksportuj wszystkie sesje';

  const importBtn = document.createElement('button');
  importBtn.className = 'btn-secondary';
  importBtn.textContent = 'Importuj wszystkie sesje';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'run-status';

  exportBtn.onclick = async () => {
    exportBtn.disabled = true;
    statusSpan.textContent = 'Eksportuje sesje...';
    const result = await window.api.exportAllSessions();
    exportBtn.disabled = false;
    if (result.canceled) {
      statusSpan.textContent = '';
    } else {
      statusSpan.textContent = result.ok
        ? `Zapisano ${result.count} sesje(i) do: ${result.filePath}`
        : `Blad: ${result.error}`;
    }
  };

  importBtn.onclick = async () => {
    importBtn.disabled = true;
    statusSpan.textContent = 'Importuje sesje...';
    const result = await window.api.importAllSessions();
    if (result.canceled) {
      importBtn.disabled = false;
      statusSpan.textContent = '';
      return;
    }
    if (!result.ok) {
      importBtn.disabled = false;
      statusSpan.textContent = `Blad: ${result.error}`;
      return;
    }
    // render() odtwarza ta sekcje od zera (nowe accountId dla nowo utworzonych kont musza
    // sie pojawic na kartach), wiec komunikat trzeba ustawic na NOWYM elemencie po
    // przebudowie - `statusSpan` z tego domkniecia jest wtedy juz odlaczony od DOM.
    await render();
    const refreshedStatus = document.querySelector('#session-transfer-section .run-status');
    if (refreshedStatus) {
      refreshedStatus.textContent = `Zaimportowano/zaktualizowano ${result.imported.length} konto/konta: ${result.imported.join(', ')}`;
    }
  };

  runRow.appendChild(exportBtn);
  runRow.appendChild(importBtn);
  runRow.appendChild(statusSpan);
  section.appendChild(runRow);

  document.getElementById('platform-list').appendChild(section);
}

async function renderPlatformSection(platform, accounts, options = {}) {
  const { showAddButton = true, allowGuarantorButton = true } = options;
  const section = document.createElement('section');
  section.className = 'platform-section';

  const header = document.createElement('h2');
  header.textContent = platform.label;
  section.appendChild(header);

  if (platform.report) {
    const reportInfo = document.createElement('p');
    reportInfo.className = 'platform-note';
    reportInfo.textContent = `Raport: ${platform.report.name} (${platform.report.menuPath})`;
    section.appendChild(reportInfo);
  }

  if (platform.note) {
    const note = document.createElement('p');
    note.className = 'platform-note';
    note.textContent = platform.note;
    section.appendChild(note);
  }

  const list = document.createElement('div');
  list.className = 'account-list';

  for (const account of accounts) {
    list.appendChild(renderAccountCard(platform, account, { allowGuarantorButton }));
  }
  section.appendChild(list);

  if (showAddButton && (platform.multiAccount || accounts.length === 0)) {
    const addBtn = document.createElement('button');
    addBtn.className = 'btn-add';
    addBtn.textContent = platform.multiAccount ? '+ Dodaj konto' : '+ Dodaj dane logowania';
    addBtn.onclick = () => {
      list.appendChild(renderAccountCard(platform, null, { allowGuarantorButton }));
      addBtn.remove();
    };
    section.appendChild(addBtn);
  }

  return section;
}

function renderAccountCard(platform, account, options = {}) {
  const { allowGuarantorButton = true } = options;
  const isNew = !account;
  const card = document.createElement('div');
  card.className = 'platform-card';

  const inputs = {};

  const labelRow = document.createElement('div');
  labelRow.className = 'field-row';
  const labelLabel = document.createElement('label');
  labelLabel.textContent = 'Nazwa / etykieta ';
  labelRow.appendChild(labelLabel);
  const labelInput = document.createElement('input');
  labelInput.type = 'text';
  labelInput.placeholder = 'np. <Name> - <City>';
  labelInput.value = account ? account.label || '' : '';
  labelRow.appendChild(labelInput);
  inputs.label = labelInput;
  card.appendChild(labelRow);

  for (const field of platform.fields) {
    const row = document.createElement('div');
    row.className = 'field-row';
    const label = document.createElement('label');
    label.textContent = FIELD_LABELS[field] || field;
    row.appendChild(label);

    const input = document.createElement('input');
    input.type = FIELD_TYPES[field] || 'text';
    const existingFieldData = account ? account.fields[field] : null;

    if (existingFieldData && existingFieldData.masked) {
      input.placeholder = existingFieldData.hasValue ? 'Zapisano - zostaw puste aby nie zmieniac' : FIELD_LABELS[field] || field;
    } else if (existingFieldData) {
      input.value = existingFieldData.value || '';
    } else {
      input.placeholder = FIELD_LABELS[field] || field;
    }
    row.appendChild(input);
    inputs[field] = input;
    card.appendChild(row);
  }

  if (platform.multiAccount) {
    const cityRow = document.createElement('div');
    cityRow.className = 'field-row';
    const cityLabel = document.createElement('label');
    cityLabel.textContent = 'Miasto (cel w PartnerTax)';
    cityRow.appendChild(cityLabel);
    const cityInput = document.createElement('input');
    cityInput.type = 'text';
    cityInput.placeholder = 'np. Wroclaw';
    cityInput.value = account ? account.city || '' : '';
    cityRow.appendChild(cityInput);
    inputs.city = cityInput;
    card.appendChild(cityRow);

    const companyRow = document.createElement('div');
    companyRow.className = 'field-row';
    const companyLabel = document.createElement('label');
    companyLabel.textContent = 'Firma (cel w PartnerTax)';
    companyRow.appendChild(companyLabel);
    const companyInput = document.createElement('input');
    companyInput.type = 'text';
    companyInput.placeholder = 'np. <Name>';
    companyInput.value = account ? account.company || '' : '';
    companyRow.appendChild(companyInput);
    inputs.company = companyInput;
    card.appendChild(companyRow);

    // Wybor typu raportu ma tylko Uber (jako jedyny dostaje z main.js liste reportTypes) -
    // pozostale platformy pobieraja swoj jedyny raport bez wyboru.
    if (platform.reportTypes) {
      const reportTypeBlock = renderReportTypeSelector(account, platform);
      card.appendChild(reportTypeBlock.element);
      inputs.reportType = reportTypeBlock.getValue;
    }

    const periodBlock = renderPeriodSelector(account, platform);
    card.appendChild(periodBlock.element);
    inputs.periodMode = periodBlock.getMode;
    inputs.periodFrom = periodBlock.getFrom;
    inputs.periodTo = periodBlock.getTo;
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  function collectAccountPayload() {
    const fields = {};
    for (const field of platform.fields) {
      fields[field] = inputs[field].value;
    }
    const payload = {
      accountId: account ? account.accountId : undefined,
      label: inputs.label.value,
      fields,
    };
    if (platform.multiAccount) {
      payload.city = inputs.city.value;
      payload.company = inputs.company.value;
      if (inputs.reportType) payload.reportType = inputs.reportType();
      payload.periodMode = inputs.periodMode();
      payload.periodFrom = inputs.periodFrom();
      payload.periodTo = inputs.periodTo();
    }
    return payload;
  }

  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn-save';
  saveBtn.textContent = 'Zapisz';
  saveBtn.onclick = async () => {
    await window.api.saveAccount(platform.id, collectAccountPayload());
    await render();
  };
  actions.appendChild(saveBtn);

  if (!isNew) {
    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn-delete';
    deleteBtn.textContent = 'Usun';
    deleteBtn.onclick = async () => {
      await window.api.deleteAccount(platform.id, account.accountId);
      await render();
    };
    actions.appendChild(deleteBtn);

    // Tworzy NIEZALEZNA kopie tego konta w zakladce Gwarant (nowy accountId, wlasne
    // dane) - edycja jednej strony nie wplywa na druga. Nie pokazujemy tego przycisku na
    // kartach juz znajdujacych sie w Gwarancie (allowGuarantorButton: false), zeby nie
    // dublowac w nieskonczonosc.
    if (allowGuarantorButton && platform.multiAccount) {
      const guarantorBtn = document.createElement('button');
      guarantorBtn.className = 'btn-secondary';
      guarantorBtn.textContent = 'Dodaj do gwaranta';
      guarantorBtn.onclick = async () => {
        guarantorBtn.disabled = true;
        await window.api.duplicateToGuarantor(platform.id, account.accountId);
        await render();
      };
      actions.appendChild(guarantorBtn);
    }
  }

  card.appendChild(actions);

  // Przycisk "Pobierz" widoczny tylko dla platform ze zdefiniowanym raportem
  // (Uber/Bolt/FreeNow) - PartnerTax to osobny modul (upload/usuwanie), bez wlasnego
  // pobierania, wiec platform.report jest dla niej celowo nieustawione.
  if (!isNew && platform.report) {
    const runRow = document.createElement('div');
    runRow.className = 'run-row';

    const runBtn = document.createElement('button');
    runBtn.className = 'btn-run';
    runBtn.textContent = 'Pobierz teraz';

    const statusSpan = document.createElement('span');
    statusSpan.className = 'run-status';
    const statusKey = `${platform.id}:${account.accountId}`;
    statusElements.set(statusKey, statusSpan);
    runButtons.set(statusKey, runBtn);

    const abortBtn = document.createElement('button');
    abortBtn.type = 'button';
    abortBtn.className = 'btn-delete';
    abortBtn.textContent = 'Przerwij';
    abortBtn.hidden = true;
    // Przycisk nigdy nie jest blokowany - nieudane przerwanie zostawia go klikalnym.
    abortBtn.onclick = () => {
      Promise.resolve(window.api.abortSync(platform.id, account.accountId)).catch(() => {});
    };

    runBtn.onclick = async () => {
      runBtn.disabled = true;
      abortBtn.hidden = false;
      statusSpan.textContent = 'Zapisuje ustawienia i uruchamiam przegladarke...';
      // "Pobierz teraz" uruchamia synchronizacje na podstawie configu zapisanego na
      // dysku (window.api.runSync przyjmuje tylko accountId - runner.js/credentialStore
      // odczytuja reszte z pliku), NIE na podstawie tego, co aktualnie widac w
      // formularzu. Bez zapisania biezacego stanu formularza przed uruchomieniem, zmiana
      // np. okresu pobierania bez wczesniejszego kliknieca "Zapisz" byla cicho ignorowana
      // - automat uzywal starego, wczesniej zapisanego okresu (zaobserwowane na zywo
      // 2026-08-25, konto Warszawa: partner zmienil zakres na 20-25 sierpnia, ale automat
      // pobral raport za "tydzien biezacy" = 24-25 sierpnia, bo to byl ostatni zapisany
      // tryb). Zapisujemy wiec biezacy stan formularza tuz przed uruchomieniem.
      let result;
      try {
        await window.api.saveAccount(platform.id, collectAccountPayload());
        result = await window.api.runSync(platform.id, account.accountId);
      } catch (error) {
        result = { ok: false, error: error.message };
      } finally {
        runBtn.disabled = false;
        abortBtn.hidden = true;
      }
      statusSpan.textContent = result.ok ? `Gotowe: ${result.filePath}` : `Blad: ${result.error}`;
      const item = { platformId: platform.id, accountId: account.accountId, label: account.label, platformLabel: platform.label };
      if (result.ok) {
        failedKeys.delete(statusKey);
        await refreshChecklists();
        return;
      }
      failedKeys.add(statusKey);
      await refreshChecklists();
      const choice = await askDecision({
        title: result.aborted ? `Przerwano: ${platform.label} - ${account.label || account.accountId}` : `Blad: ${platform.label} - ${account.label || account.accountId}`,
        message: result.error,
        tone: 'danger',
        actions: [
          { id: 'manual', label: 'Wgraj plik recznie', className: 'btn-run' },
          { id: 'close', label: 'Zamknij' },
        ],
      });
      if (choice === 'manual') await attachManualFileFlow(item);
    };

    runRow.appendChild(runBtn);
    runRow.appendChild(abortBtn);
    runRow.appendChild(statusSpan);
    card.appendChild(runRow);
  }

  return card;
}

/**
 * Lista "Typ raportu" (tylko Uber). Etykiety sa dokladnie takie, jakie Uber pokazuje w
 * polu "Typ zgloszenia" w dialogu "Wygeneruj raport" - zeby wybor w automacie dalo sie
 * bez zastanowienia zestawic z tym, co widac na stronie. Konto bez zapisanego typu
 * pokazuje typ domyslny ("Platnosci - kierowca"), czyli ten uzywany przed dodaniem tej
 * opcji.
 */
function renderReportTypeSelector(account, platform) {
  const wrapper = document.createElement('div');
  wrapper.className = 'field-row';

  const label = document.createElement('label');
  label.textContent = 'Typ raportu';
  wrapper.appendChild(label);

  const select = document.createElement('select');
  const currentType = (account && account.reportType) || platform.defaultReportType;
  for (const type of platform.reportTypes) {
    const option = document.createElement('option');
    option.value = type.id;
    option.textContent = type.label;
    option.selected = type.id === currentType;
    select.appendChild(option);
  }
  wrapper.appendChild(select);

  return { element: wrapper, getValue: () => select.value };
}

function renderPeriodSelector(account, platform) {
  const wrapper = document.createElement('div');
  wrapper.className = 'field-row period-row';

  const label = document.createElement('label');
  label.textContent = 'Okres pobierania';
  wrapper.appendChild(label);

  const radioGroup = document.createElement('div');
  radioGroup.className = 'period-options';

  const groupName = 'period-' + Math.random().toString(36).slice(2);
  const currentMode = (account && account.periodMode) || platform.defaultPeriodMode || 'current_week';

  const customDates = document.createElement('div');
  customDates.className = 'period-custom-dates';
  const fromInput = document.createElement('input');
  fromInput.type = 'date';
  fromInput.value = (account && account.periodFrom) || '';
  const toInput = document.createElement('input');
  toInput.type = 'date';
  toInput.value = (account && account.periodTo) || '';
  customDates.appendChild(fromInput);
  const dash = document.createElement('span');
  dash.textContent = ' - ';
  customDates.appendChild(dash);
  customDates.appendChild(toInput);
  customDates.style.display = currentMode === 'custom' ? 'flex' : 'none';

  const radios = [];
  for (const mode of CONFIG.periodModes) {
    const optionLabel = document.createElement('label');
    optionLabel.className = 'period-option';

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = groupName;
    radio.value = mode.id;
    radio.checked = mode.id === currentMode;
    radio.onchange = () => {
      customDates.style.display = mode.id === 'custom' ? 'flex' : 'none';
    };
    radios.push(radio);

    optionLabel.appendChild(radio);
    optionLabel.append(' ' + mode.label);
    radioGroup.appendChild(optionLabel);
  }

  wrapper.appendChild(radioGroup);
  wrapper.appendChild(customDates);

  return {
    element: wrapper,
    getMode: () => radios.find((r) => r.checked)?.value || platform.defaultPeriodMode,
    getFrom: () => fromInput.value || null,
    getTo: () => toInput.value || null,
  };
}

render();

setupThemeToggle();
renderMainTabs();
renderUpdatesSection();
