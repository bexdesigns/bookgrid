// ===== BOOKGRID APPLICATION (Google Books + manual cover upload) =====

const bookInput = document.getElementById('bookInput');
const customTitleInput = document.getElementById('customTitle');
const generateBtn = document.getElementById('generateBtn');
const progress = document.getElementById('progress');
const outputSection = document.getElementById('outputSection');
const bookGrid = document.getElementById('bookGrid');
const gridTitle = document.getElementById('gridTitle');
const googleAttribution = document.getElementById('googleAttribution'); // "Covers provided by Google Books" line in index.html

// ===== SETTINGS =====

// Paste your free Google Books API key between the quotes (see instructions).
const GOOGLE_BOOKS_API_KEY = 'AIzaSyAsGo0nwQBFqxN0rc_-3_WJtwBFSusr0ds';

const CACHE_KEY = 'bookgrid_google_cache_v1';
const MANUAL_KEY = 'bookgrid_manual_v1';
const OLD_CACHE_KEYS = ['bookgrid_cache', 'bookgrid_ol_cache_v1']; // caches from earlier versions (not used any more)
const TITLE_KEY = 'bookgrid_custom_title';

const GOOGLE_BOOKS_URL = 'https://www.googleapis.com/books/v1/volumes';
const MIN_REQUEST_INTERVAL_MS = 600;
const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_RETRY_AFTER_MS = 15000;
const MAX_RETRY_AFTER_MS = 60000;
const MAX_CONSECUTIVE_FAILURES = 3;

// Storage limits
const MAX_CACHE_ENTRIES = 1000;
const MAX_MANUAL_COVERS = 40;
const MANUAL_MAX_WIDTH = 500;
const DOUBLE_TAP_MS = 400; // two clicks/taps within this time on a cover = replace it

// Messages shown on cards that could not get a cover
const CARD_MESSAGES = {
  notfound: 'No match found',
  nocover: 'No cover available',
  nokey: 'No Google key set',
  keyproblem: 'Google key problem',
  ratelimit: 'Rate limited \u2014 try again later',
  network: 'Network error \u2014 try again',
  timeout: 'Request timed out \u2014 try again',
  server: 'Google Books unavailable \u2014 try again',
  imgfail: 'Cover image failed to load',
  invalid: 'Could not read this line',
  skipped: 'Not searched \u2014 try again'
};
const CARDS_WITH_ADD_HINT = ['notfound', 'nocover', 'imgfail'];

// ===== SAFE STORAGE (works even if localStorage is blocked, e.g. in some iframes) =====

const memoryStore = {};

function storageGet(key) {
  if (Object.prototype.hasOwnProperty.call(memoryStore, key)) return memoryStore[key];
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    delete memoryStore[key];
  } catch {
    memoryStore[key] = value;
  }
}

function storageRemove(key) {
  delete memoryStore[key];
  try {
    localStorage.removeItem(key);
  } catch {
    // nothing to remove
  }
}

// Remove caches from earlier versions of the app
OLD_CACHE_KEYS.forEach(storageRemove);

// Load cached custom title
const savedTitle = storageGet(TITLE_KEY);
if (savedTitle) {
  customTitleInput.value = savedTitle;
}

// Save custom title on input
customTitleInput.addEventListener('input', () => {
  const title = customTitleInput.value.trim();
  if (title) {
    storageSet(TITLE_KEY, title);
  } else {
    storageRemove(TITLE_KEY);
  }
});

// ===== CACHES =====

function readStore(storeKey) {
  try {
    const raw = storageGet(storeKey);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(storeKey, data, maxEntries) {
  try {
    const keys = Object.keys(data);
    if (keys.length > maxEntries) {
      keys.sort((a, b) => ((data[a] && data[a].t) || 0) - ((data[b] && data[b].t) || 0));
      keys.slice(0, keys.length - maxEntries).forEach(k => delete data[k]);
    }
    storageSet(storeKey, JSON.stringify(data));
  } catch (e) {
    console.warn('Save failed:', e);
  }
}

function getCache() {
  return readStore(CACHE_KEY);
}

function saveToCache(key, entry) {
  const cache = getCache();
  cache[key] = entry;
  writeStore(CACHE_KEY, cache, MAX_CACHE_ENTRIES);
}

// Covers the user added by hand (stored as small images in this browser)
function getManualCovers() {
  return readStore(MANUAL_KEY);
}

function saveManualCover(key, dataUrl) {
  const covers = getManualCovers();
  covers[key] = { d: dataUrl, t: Date.now() };
  writeStore(MANUAL_KEY, covers, MAX_MANUAL_COVERS);
}

function isGoogleImageUrl(url) {
  return typeof url === 'string' && /^https:\/\/books\.google\.[a-z.]+\//.test(url);
}

function googleEnabled() {
  return typeof GOOGLE_BOOKS_API_KEY === 'string' &&
    GOOGLE_BOOKS_API_KEY.trim() !== '' &&
    GOOGLE_BOOKS_API_KEY !== 'AIzaSyAsGo0nwQBFqxN0rc_-3_WJtwBFSusr0ds';
}

// ===== PARSING AND MATCHING =====

function stripQuotes(text) {
  return text.replace(/^["\s]+|["\s]+$/g, '').trim();
}

// Turns "Title by Author" into { line, title, author, hasBy }.
// Splits on the LAST " by " so titles like "Death by Water by Author" still work.
function parseBookLine(raw) {
  const line = String(raw)
    .replace(/^\s*(?:[-*\u2022]|\d+[.)])\s+/, '') // list bullets / numbering
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/(?:\.{3}|\u2026)\s*$/, '') // trailing "..." from cut-off text
    .trim();

  const match = line.match(/^(.*\S)\s+by\s+(\S.*)$/i);
  let title = line;
  let author = '';
  let hasBy = false;

  if (match) {
    title = match[1];
    author = match[2];
    hasBy = true;
  }

  return { line, title: stripQuotes(title), author: stripQuotes(author), hasBy };
}

function normalizeText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['\u2019\u2018`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function titleKey(text) {
  return normalizeText(text).replace(/^(the|a|an) /, '');
}

// Title before any subtitle ("Atmosphere: A Love Story" -> "atmosphere")
function mainTitleKey(text) {
  return titleKey(String(text || '').split(/[:\u2013\u2014]| - /)[0]);
}

// 1 = identical, 0.95 = same main title, otherwise word overlap (0 to 1)
function titleScore(wanted, found) {
  const a = titleKey(wanted);
  const b = titleKey(found);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const mainA = mainTitleKey(wanted);
  const mainB = mainTitleKey(found);
  if (mainA && mainA === mainB) return 0.95;

  const wordsA = new Set(a.split(' '));
  const wordsB = new Set(b.split(' '));
  let shared = 0;
  wordsA.forEach(word => {
    if (wordsB.has(word)) shared++;
  });
  const total = wordsA.size + wordsB.size - shared;
  return total ? shared / total : 0;
}

// True if any listed author matches the requested author.
// Forgiving on purpose: handles initials ("RF Kuang" = "R. F. Kuang"), first-name-only
// ("Lily" = "Lily King"), last-name-only, and extra text after the name.
function authorMatches(wantedAuthor, foundAuthors) {
  if (!wantedAuthor) return true;
  if (!Array.isArray(foundAuthors) || foundAuthors.length === 0) return false;

  const wantedList = String(wantedAuthor)
    .split(/\s*(?:,|;|&|\band\b)\s*/i)
    .map(normalizeText)
    .filter(Boolean);

  return wantedList.some(wanted => {
    const wantedParts = wanted.split(' ');
    const wantedCompact = wanted.replace(/ /g, '');

    return foundAuthors.some(found => {
      const foundParts = normalizeText(found).split(' ').filter(Boolean);
      if (foundParts.length === 0) return false;
      if (wantedCompact === foundParts.join('')) return true;

      // Only one word given (just a first or last name)
      if (wantedParts.length === 1) return foundParts.includes(wantedParts[0]);

      // Last name must appear, and the first name (or initial) must agree
      const foundFirst = foundParts[0];
      const foundLast = foundParts[foundParts.length - 1];
      if (!wantedParts.includes(foundLast)) return false;
      if (foundParts.length === 1) return true;
      return wantedParts
        .filter(part => part !== foundLast)
        .some(part => {
          // Two full first names must agree; an initial only needs to match the first letter
          if (part.length > 2 && foundFirst.length > 2) {
            return part === foundFirst || part.startsWith(foundFirst) || foundFirst.startsWith(part);
          }
          return part.charAt(0) === foundFirst.charAt(0);
        });
    });
  });
}

// Chooses the best search result that has a cover image.
// Returns { status: 'ok', doc } | { status: 'nocover' } | { status: 'notfound' }
function pickCover(docs, interpretations) {
  let sawMatchWithoutCover = false;

  for (const attempt of interpretations) {
    const minScore = attempt.author ? 0.8 : 0.95;
    const candidates = [];

    docs.forEach((doc, index) => {
      if (!doc || typeof doc !== 'object') return;
      const score = titleScore(attempt.title, doc.title);
      if (score < minScore) return;
      if (!authorMatches(attempt.author, doc.authors)) return;
      candidates.push({ doc, score, index });
    });

    if (candidates.length === 0) continue;

    // Only consider the closest title matches, in Google's relevance order
    const topScore = Math.max(...candidates.map(c => c.score));
    const closest = candidates
      .filter(c => c.score >= topScore - 0.05)
      .sort((a, b) => a.index - b.index);

    const withCover = closest.find(c => isGoogleImageUrl(c.doc.imageUrl));
    if (withCover) {
      return { status: 'ok', doc: withCover.doc };
    }
    sawMatchWithoutCover = true;
  }

  return { status: sawMatchWithoutCover ? 'nocover' : 'notfound' };
}

function bookKey(book) {
  return normalizeText(book.title) + '|' + normalizeText(book.author);
}

// ===== GOOGLE BOOKS REQUESTS (throttled, with retries) =====

class ApiError extends Error {
  constructor(kind, retryAfterMs, detail) {
    super(kind);
    this.kind = kind; // 'ratelimit' | 'network' | 'timeout' | 'server' | 'keyproblem'
    this.retryAfterMs = retryAfterMs;
    this.detail = detail || ''; // Google's own explanation, when it gives one
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Spaces requests at least MIN_REQUEST_INTERVAL_MS apart
let nextRequestTime = 0;
async function waitForRequestSlot() {
  const now = Date.now();
  const startAt = Math.max(now, nextRequestTime);
  nextRequestTime = startAt + MIN_REQUEST_INTERVAL_MS;
  if (startAt > now) {
    await sleep(startAt - now);
  }
}

function parseRetryAfter(response) {
  let ms = DEFAULT_RETRY_AFTER_MS;
  try {
    const header = response.headers && response.headers.get('Retry-After');
    const seconds = header ? parseInt(header, 10) : NaN;
    if (!isNaN(seconds) && seconds >= 0) ms = seconds * 1000;
  } catch {
    // header not readable; use default
  }
  return Math.min(Math.max(ms, MIN_REQUEST_INTERVAL_MS), MAX_RETRY_AFTER_MS);
}

async function fetchOnce(url) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => {
    if (controller) controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, controller ? { signal: controller.signal } : undefined);

    if (response.status === 429) {
      throw new ApiError('ratelimit', parseRetryAfter(response));
    }
    if (!response.ok) {
      if ([400, 401, 403].includes(response.status)) {
        let text = '';
        let detail = '';
        try {
          const body = await response.json();
          text = JSON.stringify(body);
          const err = (body && body.error) || {};
          const reason = (err.details && err.details[0] && err.details[0].reason) ||
            (err.errors && err.errors[0] && err.errors[0].reason) || err.status || '';
          detail = `${err.message || ''} ${reason ? '[' + reason + ']' : ''}`.trim();
        } catch {
          // no readable body
        }
        if (/rateLimit|quota|dailyLimit/i.test(text)) throw new ApiError('ratelimit');
        if (response.status !== 400 || /api.?key|keyInvalid/i.test(text)) {
          throw new ApiError('keyproblem', undefined, detail || `HTTP ${response.status}`);
        }
      }
      throw new ApiError('server');
    }

    try {
      return await response.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw new ApiError('timeout');
      throw new ApiError('server');
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err && err.name === 'AbortError') throw new ApiError('timeout');
    throw new ApiError('network');
  } finally {
    clearTimeout(timer);
  }
}

// One Google Books search, with a single retry for temporary problems
async function googleSearch(query) {
  const params = new URLSearchParams({
    q: query,
    maxResults: '20',
    printType: 'books',
    fields: 'items(volumeInfo(title,authors,imageLinks))',
    key: GOOGLE_BOOKS_API_KEY.trim()
  });
  const url = `${GOOGLE_BOOKS_URL}?${params.toString()}`;
  let attempt = 0;

  while (true) {
    attempt++;
    await waitForRequestSlot();

    try {
      const data = await fetchOnce(url);
      const items = Array.isArray(data && data.items) ? data.items : [];

      return items.map(item => {
        const info = (item && item.volumeInfo) || {};
        const links = info.imageLinks || {};
        const raw = links.thumbnail || links.smallThumbnail || '';
        const imageUrl = raw ? raw.replace(/^http:\/\//, 'https://').replace(/&edge=curl/, '') : '';
        return { title: info.title, authors: info.authors, imageUrl };
      });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;

      if (err.kind === 'ratelimit' && attempt < 2) {
        const pause = err.retryAfterMs || DEFAULT_RETRY_AFTER_MS;
        setProgress(`Google Books asked us to slow down. Pausing ${Math.ceil(pause / 1000)} seconds...`);
        nextRequestTime = Math.max(nextRequestTime, Date.now() + pause);
        continue;
      }

      if (['network', 'timeout', 'server'].includes(err.kind) && attempt < 2) {
        await sleep(2000);
        continue;
      }

      throw err;
    }
  }
}

// ===== FIND A COVER FOR ONE BOOK =====

// Order: your own uploaded cover, saved matches, then Google Books
async function lookupCover(book) {
  if (!book.title) return { status: 'invalid' };

  const key = bookKey(book);

  const manual = getManualCovers()[key];
  if (manual && typeof manual.d === 'string' && manual.d.indexOf('data:image/') === 0) {
    return { status: 'ok', imageUrl: manual.d, source: 'manual' };
  }

  const cached = getCache()[key];
  if (cached && isGoogleImageUrl(cached.u)) {
    return { status: 'ok', imageUrl: cached.u, source: 'google' };
  }

  if (!googleEnabled()) return { status: 'nokey' };

  // If the line contained " by ", also allow that the whole line is the title
  // (e.g. "Death by Water" with no author listed)
  const interpretations = [{ title: book.title, author: book.author }];
  if (book.hasBy) interpretations.push({ title: book.line, author: '' });

  // Search 1: by title (most reliable), then check the author ourselves
  // Search 2: title plus author words, helps for very common titles
  // Search 3: the whole line as a title
  const clean = text => text.replace(/"/g, '');
  const queries = [`intitle:"${clean(book.title)}"`];
  if (book.author) queries.push(`${clean(book.title)} ${clean(book.author)}`);
  if (book.hasBy) queries.push(`intitle:"${clean(book.line)}"`);

  let sawMatchWithoutCover = false;

  for (const query of queries) {
    const docs = await googleSearch(query);
    const outcome = pickCover(docs, interpretations);

    if (outcome.status === 'ok') {
      saveToCache(key, { u: outcome.doc.imageUrl, t: Date.now() });
      return { status: 'ok', imageUrl: outcome.doc.imageUrl, source: 'google' };
    }
    if (outcome.status === 'nocover') sawMatchWithoutCover = true;
  }

  return { status: sawMatchWithoutCover ? 'nocover' : 'notfound' };
}

// ===== GRID RENDERING =====

function setProgress(text) {
  progress.textContent = text;
  progress.classList.add('active');
}

let lastDragEnd = 0;

// Resize an uploaded image so it stays small enough to save in the browser
function fileToCoverDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read failed'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('not an image'));
      img.onload = () => {
        try {
          const scale = Math.min(1, MANUAL_MAX_WIDTH / img.width);
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch {
          resolve(reader.result);
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// Click a blank card to add your own cover from your device
function pickManualCover(div, entry, label) {
  if (Date.now() - lastDragEnd < 400) return; // ignore the click that ends a drag

  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const dataUrl = await fileToCoverDataUrl(file);
      saveManualCover(bookKey(entry), dataUrl);
      fillCard(div, { status: 'ok', imageUrl: dataUrl, source: 'manual' }, label, entry);
    } catch {
      setProgress('That image could not be read. Please try a JPG or PNG file.');
    }
  };
  input.click();
}

// Double-click (or double-tap) a finished cover to replace it with your own image.
// Nothing is drawn on the covers, so screenshots stay clean.
function enableReplaceOnDoubleClick(div, entry, label) {
  let lastTap = 0;
  div.style.touchAction = 'manipulation'; // stops double-tap from zooming the page
  div.onclick = () => {
    if (Date.now() - lastDragEnd < 400) return; // ignore the click that ends a drag
    const now = Date.now();
    if (now - lastTap < DOUBLE_TAP_MS) {
      lastTap = 0;
      pickManualCover(div, entry, label);
    } else {
      lastTap = now;
    }
  };
}

// Puts a cover image, or a message card, inside a book cover element
function fillCard(div, result, label, entry) {
  div.textContent = '';
  div.onclick = null;
  div.style.cursor = '';
  div.style.touchAction = '';
  div.title = '';
  div.classList.remove('placeholder');

  if (result.status === 'ok') {
    const img = document.createElement('img');
    img.alt = label;
    img.onerror = () => fillCard(div, { status: 'imgfail' }, label, entry);
    img.src = result.imageUrl;
    div.appendChild(img);
    enableReplaceOnDoubleClick(div, entry, label);
    return;
  }

  div.classList.add('placeholder');
  div.title = label;
  div.textContent = CARD_MESSAGES[result.status] || CARD_MESSAGES.server;

  if (CARDS_WITH_ADD_HINT.includes(result.status)) {
    const hint = document.createElement('span');
    hint.textContent = 'Click to add your own cover';
    hint.style.display = 'block';
    hint.style.marginTop = '6px';
    hint.style.fontSize = '0.7rem';
    hint.style.opacity = '0.8';
    div.appendChild(hint);
  }

  if (result.status !== 'invalid') {
    div.style.cursor = 'pointer';
    div.onclick = () => pickManualCover(div, entry, label);
  }
}

// Create book cover element
function createBookCover(result, label, entry) {
  const div = document.createElement('div');
  div.className = 'book-cover';
  div.style.userSelect = 'none';
  div.style.webkitUserSelect = 'none';
  fillCard(div, result, label, entry);
  return div;
}

// Initialize SortableJS
let sortableInstance = null;
function initializeSortable() {
  try {
    if (sortableInstance) sortableInstance.destroy();
    sortableInstance = new Sortable(bookGrid, {
      animation: 150,
      ghostClass: 'sortable-ghost',
      forceFallback: true, // Better mobile support
      touchStartThreshold: 5,
      onEnd: () => {
        lastDragEnd = Date.now();
      }
    });
  } catch (e) {
    console.warn('Drag-and-drop could not start:', e);
  }
}

function shortLabel(text) {
  return text.length > 40 ? text.slice(0, 37) + '...' : text;
}

function listBooks(entries) {
  const shown = entries.slice(0, 4).map(e => shortLabel(e.line));
  const extra = entries.length - shown.length;
  return shown.join('; ') + (extra > 0 ? ` (+${extra} more)` : '');
}

function buildSummary(total, found, problems, abortKind, keyDetail) {
  const parts = [`Found ${found} of ${total} covers.`];

  if (problems.nokey.length) {
    parts.push('No Google Books API key has been added to app.js yet, so new covers cannot be looked up.');
  }
  if (problems.notfound.length) {
    parts.push(`No match found for: ${listBooks(problems.notfound)}. Check the spelling of the title and author.`);
  }
  if (problems.nocover.length) {
    parts.push(`Matched, but no cover is available for: ${listBooks(problems.nocover)}.`);
  }
  if (problems.invalid.length) {
    parts.push(`Could not read: ${listBooks(problems.invalid)}.`);
  }
  if (problems.failed.length) {
    parts.push(`Network or server problem on: ${listBooks(problems.failed)}.`);
  }

  if (abortKind === 'keyproblem') {
    let where = '';
    try {
      where = window.location.origin;
    } catch {
      where = '';
    }
    parts.push('Google Books rejected the API key, so the remaining books were not searched.');
    if (keyDetail) parts.push(`Google says: "${keyDetail.slice(0, 250)}"`);
    if (where) parts.push(`This page is running at: ${where} (a website-restricted key must list this address).`);
  } else if (abortKind === 'ratelimit') {
    parts.push('Google Books is limiting requests right now (the daily free limit may be used up), so the remaining books were not searched. Wait a while and click Generate Book Grid again. Covers already found are saved.');
  } else if (abortKind) {
    parts.push('Google Books could not be reached, so the remaining books were not searched. Check your connection and try again in a few minutes. Covers already found are saved.');
  } else if (problems.failed.length) {
    parts.push('Please try again in a few minutes.');
  }

  if (problems.notfound.length || problems.nocover.length) {
    parts.push('Tip: click a blank card to add your own cover image.');
  }

  return parts.join(' ');
}

// Generate grid
let isGenerating = false;

async function generateGrid() {
  // Prevent overlapping searches
  if (isGenerating) return;

  const input = bookInput.value.trim();

  if (!input) {
    setProgress('Please paste your book list first!');
    return;
  }

  // Parse books
  const entries = input.split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(parseBookLine);

  if (entries.length === 0) {
    setProgress('Please enter at least one book!');
    return;
  }

  isGenerating = true;

  try {
    // Clear previous grid
    bookGrid.innerHTML = '';
    outputSection.classList.remove('active');
    if (googleAttribution) googleAttribution.style.display = 'none';

    // Update custom title
    const customTitle = customTitleInput.value.trim();
    if (customTitle) {
      gridTitle.textContent = customTitle;
      gridTitle.classList.add('active');
    } else {
      gridTitle.classList.remove('active');
    }

    // Disable button and show progress
    generateBtn.disabled = true;
    setProgress(`Fetching covers... (0/${entries.length})`);

    const problems = { notfound: [], nocover: [], invalid: [], failed: [], nokey: [] };
    let found = 0;
    let googleUsed = 0;
    let abortKind = null;
    let keyDetail = '';
    let consecutiveFailures = 0;

    // Look up covers one at a time (requests are spaced out automatically)
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      let result;

      if (abortKind) {
        result = { status: 'skipped' };
      } else {
        setProgress(`Fetching covers... (${i + 1}/${entries.length})`);

        try {
          result = await lookupCover(entry);
        } catch (err) {
          result = { status: err && err.kind ? err.kind : 'server' };
          if (err && err.detail) keyDetail = err.detail;
        }

        if (result.status === 'ratelimit' || result.status === 'keyproblem') {
          abortKind = result.status;
        } else if (['network', 'timeout', 'server'].includes(result.status)) {
          problems.failed.push(entry);
          consecutiveFailures++;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) abortKind = result.status;
        } else {
          consecutiveFailures = 0;
          if (result.status === 'ok') {
            found++;
            if (result.source === 'google') googleUsed++;
          } else if (problems[result.status]) {
            problems[result.status].push(entry);
          }
        }
      }

      bookGrid.appendChild(createBookCover(result, entry.line, entry));
    }

    // Show output
    generateBtn.disabled = false;
    if (found === entries.length) {
      progress.classList.remove('active');
    } else {
      setProgress(buildSummary(entries.length, found, problems, abortKind, keyDetail));
    }
    if (googleAttribution) googleAttribution.style.display = googleUsed > 0 ? 'block' : 'none';
    outputSection.classList.add('active');

    // Initialize drag-and-drop
    initializeSortable();

    // Scroll to grid
    setTimeout(() => {
      outputSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 100);
  } catch (e) {
    console.error('Unexpected error:', e);
    setProgress('Something went wrong while building the grid. Please try again.');
  } finally {
    isGenerating = false;
    generateBtn.disabled = false;
  }
}

// Tip about replacing covers, added to the instructions box (not part of the grid screenshot)
const instructionsBox = document.querySelector('.instructions');
if (instructionsBox) {
  const tip = document.createElement('p');
  const tipLabel = document.createElement('strong');
  tipLabel.textContent = 'Replace a cover:';
  tip.appendChild(tipLabel);
  tip.appendChild(document.createTextNode(' Double-click (or double-tap) any cover to upload your own image.'));
  instructionsBox.appendChild(tip);
}

// ===== AUTO-RESIZE FOR WORDPRESS EMBED =====
// When this page is inside an iframe, tell the parent page how tall the content is
// so the iframe can fit it exactly (no big empty gap). Does nothing outside an iframe.
let lastSentHeight = 0;
function sendHeightToParent() {
  try {
    if (window.parent === window) return;
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (!height || height === lastSentHeight) return;
    lastSentHeight = height;
    window.parent.postMessage({ type: 'bookgrid-height', height }, '*');
  } catch {
    // parent not reachable; nothing to do
  }
}

if (window.parent !== window) {
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(sendHeightToParent).observe(document.body);
  }
  window.addEventListener('load', sendHeightToParent);
  window.addEventListener('resize', sendHeightToParent);
  // Cover images load after the grid is built, so check again as they arrive
  bookGrid.addEventListener('load', sendHeightToParent, true);
  // The parent can ask for the height again (used when the page first loads)
  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'bookgrid-request-height') {
      lastSentHeight = 0;
      sendHeightToParent();
    }
  });
  setTimeout(sendHeightToParent, 300);
}

// Event listener
generateBtn.addEventListener('click', generateGrid);

// Ctrl+Enter (or Cmd+Enter) in the textarea also generates the grid
bookInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    generateBtn.click();
  }
});
