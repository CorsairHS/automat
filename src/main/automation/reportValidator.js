const path = require('path');
const { toISODate, computePeriodRange } = require('./dateRange');
const { UBER_REPORT_TYPES } = require('../platforms');

/**
 * Poniedzialek tygodnia ISO-8601 danego numeru/roku (tydzien 1 = tydzien zawierajacy
 * pierwszy czwartek roku, rownowaznie: tydzien zawierajacy 4 stycznia).
 */
function getIsoWeekMonday(year, week) {
  const jan4 = new Date(year, 0, 4);
  const jan4DayIso = jan4.getDay() === 0 ? 7 : jan4.getDay(); // Mon=1..Sun=7
  const week1Monday = new Date(jan4);
  week1Monday.setDate(jan4.getDate() - (jan4DayIso - 1));
  const monday = new Date(week1Monday);
  monday.setDate(week1Monday.getDate() + (week - 1) * 7);
  monday.setHours(0, 0, 0, 0);
  return monday;
}

const POLISH_DIACRITICS = { ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z' };

function normalizeForCompare(text) {
  return text
    .toLowerCase()
    .replace(/[ąćęłńóśźż]/g, (ch) => POLISH_DIACRITICS[ch])
    .replace(/[^a-z0-9]/g, '');
}

// Uber w nazwie pliku WYCINA znaki spoza ASCII zamiast je transliterowac
// ("Wrocław" -> "WROCAW", "Spółka" -> "SPKA"), wiec porownujemy tez wersje z usunietymi
// polskimi znakami - inaczej "wrocaw" nie pasuje do "wroclaw".
function normalizeStripped(text) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function namesMatch(fileName, expectedName) {
  const pairs = [
    [normalizeForCompare(fileName), normalizeForCompare(expectedName)],
    [normalizeStripped(fileName), normalizeStripped(expectedName)],
  ];
  return pairs.some(([a, b]) => a && b && (a.includes(b) || b.includes(a)));
}

// Zgloszenie klienta 2026-12-28: Uber zmienil nazwy organizacji z nazwy firmy
// ("UNITY DRIVE ...") na nazwe miasta ("WARSZAWA", "WROCŁAW"), wiec plik nazywa sie
// np. "...-payments_driver-WROCAW.csv". Przyjmujemy plik, jesli nazwa w pliku pasuje do
// skonfigurowanej firmy ALBO do miasta konta - miasto nadal chroni przed pomyleniem kont
// (konta jednej firmy roznia sie wlasnie miastem).
function companiesMatch(fileCompany, accountCompany, accountCity) {
  if (!fileCompany) return true;
  if (!normalizeForCompare(accountCompany || '')) return true;
  if (namesMatch(fileCompany, accountCompany)) return true;
  return Boolean(accountCity) && namesMatch(fileCompany, accountCity);
}

function labelMatchesCity(label, city) {
  if (!label || !city) return true;
  return normalizeForCompare(label).includes(normalizeForCompare(city));
}

const PL_MONTHS = { sty: 0, lut: 1, mar: 2, kwi: 3, maj: 4, cze: 5, lip: 6, sie: 7, wrz: 8, paz: 9, lis: 10, gru: 11 };

function parsePolishMonthDate(day, monthAbbrev, year) {
  const key = normalizeForCompare(monthAbbrev).slice(0, 3);
  const monthIndex = PL_MONTHS[key];
  if (monthIndex === undefined) {
    throw new Error(`Nierozpoznany skrot miesiaca: "${monthAbbrev}"`);
  }
  return toISODate(new Date(Number(year), monthIndex, Number(day)));
}

function isoWeekRange(year, week) {
  const monday = getIsoWeekMonday(Number(year), Number(week));
  const sunday = new Date(monday);
  sunday.setDate(sunday.getDate() + 6);
  return { periodStart: toISODate(monday), periodEnd: toISODate(sunday) };
}

function parseBoltFilename(filename) {
  // Od 2026-10-13 Bolt nazywa raport pelnego tygodnia numerem tygodnia ISO
  // ("Zarobki na kierowce-2026W41-<firma>.csv") zamiast zakresem dat - zgloszenie klienta,
  // poprawny plik byl odrzucany jako "nierozpoznany format". Stary format zostaje
  // obslugiwany (np. zakres niestandardowy, ktory nie jest pelnym tygodniem).
  const weekMatch = filename.match(/^Zarobki na kierowc.-(\d{4})W(\d{1,2})-(.+)\.csv$/i);
  if (weekMatch) {
    const [, year, week, company] = weekMatch;
    return { company, ...isoWeekRange(year, week) };
  }

  const match = filename.match(/^Zarobki na kierowc.-(\d{1,2}) (\S+) (\d{4})-(\d{1,2}) (\S+) (\d{4})-(.+)\.csv$/i);
  if (!match) {
    throw new Error(`Nierozpoznany format nazwy pliku Bolt: "${filename}"`);
  }
  const [, d1, m1, y1, d2, m2, y2, company] = match;
  return {
    company,
    periodStart: parsePolishMonthDate(d1, m1, y1),
    periodEnd: parsePolishMonthDate(d2, m2, y2),
  };
}

// Czlon z typem raportu ("payments_driver", "trips", ...) zalezy od typu wybranego w
// konfiguracji konta, ale dopuszczamy wylacznie ZNANE slugi zamiast dowolnego tekstu:
// przy dowolnym wzorcu regex zjadlby poczatek nazwy firmy i cicho zwracal obcieta firme,
// co przepuscilaby walidacja zgodnosci firmy.
const UBER_REPORT_SLUG_PATTERN = UBER_REPORT_TYPES.map((type) => type.fileSlug).join('|');

function parseUberFilename(filename) {
  const match = filename.match(
    new RegExp(`^(\\d{4})(\\d{2})(\\d{2})-(\\d{4})(\\d{2})(\\d{2})-(?:${UBER_REPORT_SLUG_PATTERN})-(.+)\\.csv$`, 'i')
  );
  if (!match) {
    throw new Error(`Nierozpoznany format nazwy pliku Uber: "${filename}"`);
  }
  const [, y1, m1, d1, y2, m2, d2, company] = match;
  return {
    company,
    periodStart: `${y1}-${m1}-${d1}`,
    periodEnd: `${y2}-${m2}-${d2}`,
  };
}

function parseFreenowFilename(filename) {
  const match = filename.match(/^earnings_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})_with_VAT\.csv$/i);
  if (!match) {
    throw new Error(`Nierozpoznany format nazwy pliku FreeNow: "${filename}"`);
  }
  const [, periodStart, periodEnd] = match;
  return { company: null, periodStart, periodEnd };
}

function parseBoltFoodFilename(filename) {
  const match = filename.match(/_(\d{4})_W(\d{1,2})\.csv$/i);
  if (!match) {
    throw new Error(`Nierozpoznany format nazwy pliku Bolt Food: "${filename}"`);
  }
  const [, year, week] = match;
  return { company: null, ...isoWeekRange(year, week) };
}

const PLATFORM_PARSERS = {
  bolt: parseBoltFilename,
  uber: parseUberFilename,
  freenow: parseFreenowFilename,
  boltfood: parseBoltFoodFilename,
};

class ReportValidationError extends Error {}

function validateDownloadedReport({ platformId, account, filePath }) {
  const parser = PLATFORM_PARSERS[platformId];
  if (!parser) {
    throw new ReportValidationError(`Brak walidatora nazwy pliku dla platformy: ${platformId}`);
  }

  const filename = path.basename(filePath);
  let parsed;
  try {
    parsed = parser(filename);
  } catch (error) {
    throw new ReportValidationError(
      `Nie rozpoznano formatu nazwy pobranego pliku (${platformId}): "${filename}". ${error.message}`
    );
  }

  // Bolt Food nie ma wyboru zakresu dat przy pobieraniu - platforma sama generuje
  // raporty tygodniowe wg wlasnego harmonogramu, a aplikacja pobiera "najnowszy
  // opublikowany wiersz" tego typu (patrz komentarz w platforms/boltfood.js). W
  // stabilnym cyklu dzialania oznacza to, ze najnowszy opublikowany kompletny
  // tydzien to zawsze tydzien poprzedzajacy biezacy (Bolt Food nie publikuje
  // jeszcze niezakonczonego tygodnia biezacego). Dlatego dla tej platformy zawsze
  // porownujemy z "tydzien poprzedni" wzgledem "teraz", ignorujac
  // periodMode/periodFrom/periodTo skonfigurowane na koncie - te ustawienia
  // odnosza sie do wyboru zakresu w GUI, ktorego Bolt Food strukturalnie nie ma.
  // Nadal chroni to przed uploadem nieaktualnego/zlego raportu (np. sprzed wielu
  // tygodni przez blad sesji), tylko bez twardego blokowania normalnej,
  // dzialajacej pracy platformy.
  // Uber rozlicza okresy poniedzialek-poniedzialek (7 dni) - patrz komentarz przy
  // `mondayToMonday` w dateRange.js oraz analogiczne wywolanie w platforms/uber.js.
  const expected = platformId === 'boltfood'
    ? computePeriodRange({ periodMode: 'previous_week' })
    : computePeriodRange(
        {
          periodMode: account.periodMode,
          periodFrom: account.periodFrom,
          periodTo: account.periodTo,
        },
        new Date(),
        { mondayToMonday: platformId === 'uber' }
      );

  if (parsed.periodStart !== expected.from || parsed.periodEnd !== expected.to) {
    throw new ReportValidationError(
      `Zly tydzien w pobranym pliku (${platformId}, konto "${account.label}"): plik dotyczy ${parsed.periodStart} - ${parsed.periodEnd}, oczekiwano ${expected.from} - ${expected.to}.`
    );
  }

  if (!companiesMatch(parsed.company, account.company, account.city)) {
    throw new ReportValidationError(
      `Zla firma w pobranym pliku (${platformId}, konto "${account.label}"): plik wskazuje na "${parsed.company}", skonfigurowana firma to "${account.company}"${account.city ? `, miasto "${account.city}"` : ''}.`
    );
  }

  if (!labelMatchesCity(account.label, account.city)) {
    throw new ReportValidationError(
      `Niespojna konfiguracja konta: etykieta "${account.label}" nie zawiera skonfigurowanego miasta "${account.city}". Sprawdz ustawienia konta.`
    );
  }
}

module.exports = {
  getIsoWeekMonday,
  normalizeForCompare,
  companiesMatch,
  labelMatchesCity,
  parseBoltFilename,
  parseUberFilename,
  parseFreenowFilename,
  parseBoltFoodFilename,
  ReportValidationError,
  validateDownloadedReport,
};
