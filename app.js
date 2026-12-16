// ===== BOOKGRID APPLICATION (Open Library edition) =====

const bookInput = document.getElementById('bookInput');
const customTitleInput = document.getElementById('customTitle');
const generateBtn = document.getElementById('generateBtn');
const progress = document.getElementById('progress');
const outputSection = document.getElementById('outputSection');
const bookGrid = document.getElementById('bookGrid');
const gridTitle = document.getElementById('gridTitle');

const CACHE_KEY = 'bookgrid_ol_cache_v1';
const OLD_CACHE_KEY = 'bookgrid_cache'; // Google Books cache from the previous version
const TITLE_KEY = 'bookgrid_custom_title';

// Open Library settings
const OL_SEARCH_URL = 'https://openlibrary.org/search.json';
const OL_COVER_URL = 'https://covers.openlibrary.org/b/id/';
const OL_FIELDS = 'key,title,author_name,cover_i';
const MIN_REQUEST_INTERVAL_MS = 1100;   // Open Library: 1 request/second for unidentified apps
const REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_RETRY_AFTER_MS = 15000;
const MAX_RETRY_AFTER_MS = 60000;
const MAX_CACHE_ENTRIES = 1000;
const MAX_CONSECUTIVE_FAILURES = 3;

// Messages shown on cards that could not get a cover
const CARD_MESSAGES = {
  notfound: 'No match found',
  nocover: 'No cover available',
  ratelimit: 'Rate limited \u2014 try again later',
  network: 'Network error \u2014 try again',
  timeout: 'Request timed out \u2014 try again',
  server: 'Open Library unavailable \u2014 try again',
  imgfail: 'Cover image failed to load',
  invalid: 'Could not read this line',
  skipped: 'Not searched \u2014 try again'
};

// ===== SAFE STORAGE (works even if localStorage is blocked, e.g. in some iframes) =====

const memoryStore = {};

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    memoryStore[key] = value;
  }
}

function storageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    delete memoryStore[key];
  }
}

// Remove the old Google Books cache (it is not used any more)
storageRemove(OLD_CACHE_KEY);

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

// ===== CACHE =====

function getCache() {
  try {
    const raw = storageGet(CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveToCache(key, entry) {
  try {
    const cache = getCache();
    cache[key] = entry;
    const keys = Object.keys(cache);
    if (keys.length > MAX_CACHE_ENTRIES) {
      keys.sort((a, b) => ((cache[a] && cache[a].t) || 0) - ((cache[b] && cache[b].t) || 0));
      keys.slice(0, keys.length - MAX_CACHE_ENTRIES).forEach(k => delete cache[k]);
    }
    storageSet(CACHE_KEY, JSON.stringify(cache));
  } catch (e) {
    console.warn('Cache save failed:', e);
  }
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

// True if any listed Open Library author matches the requested author.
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

// Chooses the best search result that has a cover.
// Returns { status: 'ok', coverId } | { status: 'nocover' } | { status: 'notfound' }
function pickCover(docs, interpretations) {
  let sawMatchWithoutCover = false;

  for (const attempt of interpretations) {
    const minScore = attempt.author ? 0.8 : 0.95;
    const candidates = [];

    docs.forEach((doc, index) => {
      if (!doc || typeof doc !== 'object') return;
      const score = titleScore(attempt.title, doc.title);
      if (score < minScore) return;
      if (!authorMatches(attempt.author, doc.author_name)) return;
      candidates.push({ doc, score, index });
    });

    if (candidates.length === 0) continue;

    // Only consider the closest title matches, in Open Library's relevance order
    const topScore = Math.max(...candidates.map(c => c.score));
    const closest = candidates
      .filter(c => c.score >= topScore - 0.05)
      .sort((a, b) => a.index - b.index);

    const withCover = closest.find(c => Number.isInteger(c.doc.cover_i) && c.doc.cover_i > 0);
    if (withCover) {
      return { status: 'ok', coverId: withCover.doc.cover_i };
    }
    sawMatchWithoutCover = true;
  }

  return { status: sawMatchWithoutCover ? 'nocover' : 'notfound' };
}

function bookKey(book) {
  return normalizeText(book.title) + '|' + normalizeText(book.author);
}

// ===== OPEN LIBRARY REQUESTS (throttled, with retries) =====

class OLError extends Error {
  constructor(kind, retryAfterMs) {
    super(kind);
    this.kind = kind; // 'ratelimit' | 'network' | 'timeout' | 'server'
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Guarantees at least MIN_REQUEST_INTERVAL_MS between any two Open Library searches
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
      throw new OLError('ratelimit', parseRetryAfter(response));
    }
    if (!response.ok) {
      throw new OLError('server');
    }

    try {
      return await response.json();
    } catch (e) {
      if (e && e.name === 'AbortError') throw new OLError('timeout');
      throw new OLError('server');
    }
  } catch (err) {
    if (err instanceof OLError) throw err;
    if (err && err.name === 'AbortError') throw new OLError('timeout');
    throw new OLError('network');
  } finally {
    clearTimeout(timer);
  }
}

// One search request, with a single retry for temporary problems
async function openLibrarySearch(params) {
  const url = `${OL_SEARCH_URL}?${params.toString()}`;
  let attempt = 0;

  while (true) {
    attempt++;
    await waitForRequestSlot();

    try {
      const data = await fetchOnce(url);
      return Array.isArray(data && data.docs) ? data.docs : [];
    } catch (err) {
      if (!(err instanceof OLError)) throw err;

      if (err.kind === 'ratelimit' && attempt < 2) {
        const pause = err.retryAfterMs || DEFAULT_RETRY_AFTER_MS;
        setProgress(`Open Library asked us to slow down. Pausing ${Math.ceil(pause / 1000)} seconds...`);
        nextRequestTime = Math.max(nextRequestTime, Date.now() + pause);
        continue;
      }

      if (err.kind !== 'ratelimit' && attempt < 2) {
        await sleep(2000);
        continue;
      }

      throw err;
    }
  }
}

// Finds the cover ID for one book (cache first, then Open Library)
async function lookupCover(book) {
  if (!book.title) return { status: 'invalid' };

  const key = bookKey(book);
  const cached = getCache()[key];
  if (cached && Number.isInteger(cached.id) && cached.id > 0) {
    return { status: 'ok', coverId: cached.id, fromCache: true };
  }

  // If the line contained " by ", also allow that the whole line is the title
  // (e.g. "Death by Water" with no author listed)
  const interpretations = [{ title: book.title, author: book.author }];
  if (book.hasBy) interpretations.push({ title: book.line, author: '' });

  // Search 1: by title only (most reliable), then check the author ourselves
  const byTitle = new URLSearchParams({ title: book.title, fields: OL_FIELDS, limit: '20' });
  let outcome = pickCover(await openLibrarySearch(byTitle), interpretations);

  // Search 2: title plus author, helps for very common titles
  if (outcome.status === 'notfound' && book.author) {
    const byAuthor = new URLSearchParams({ title: book.title, author: book.author, fields: OL_FIELDS, limit: '20' });
    outcome = pickCover(await openLibrarySearch(byAuthor), interpretations);
  }

  // Search 3: general search using the full line
  if (outcome.status === 'notfound') {
    const general = new URLSearchParams({ q: book.line, fields: OL_FIELDS, limit: '20' });
    outcome = pickCover(await openLibrarySearch(general), interpretations);
  }

  if (outcome.status === 'ok') {
    saveToCache(key, { id: outcome.coverId, t: Date.now() });
  }
  return outcome;
}

// ===== GRID RENDERING =====

function setProgress(text) {
  progress.textContent = text;
  progress.classList.add('active');
}

function makePlaceholder(div, message, label) {
  div.textContent = message;
  div.classList.add('placeholder');
  div.title = label;
}

// Create book cover element
function createBookCover(result, label) {
  const div = document.createElement('div');
  div.className = 'book-cover';

  if (result.status === 'ok') {
    const img = document.createElement('img');
    img.alt = label;
    img.onerror = () => {
      div.textContent = '';
      makePlaceholder(div, CARD_MESSAGES.imgfail, label);
    };
    // default=false makes Open Library return an error (not a blank image) when a cover is missing
    img.src = `${OL_COVER_URL}${result.coverId}-L.jpg?default=false`;
    div.appendChild(img);
  } else {
    makePlaceholder(div, CARD_MESSAGES[result.status] || CARD_MESSAGES.server, label);
  }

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
      touchStartThreshold: 5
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

function buildSummary(total, found, problems, abortKind) {
  const parts = [`Found ${found} of ${total} covers.`];

  if (problems.notfound.length) {
    parts.push(`No match found for: ${listBooks(problems.notfound)}. Check the spelling of the title and author.`);
  }
  if (problems.nocover.length) {
    parts.push(`Matched, but Open Library has no cover for: ${listBooks(problems.nocover)}.`);
  }
  if (problems.invalid.length) {
    parts.push(`Could not read: ${listBooks(problems.invalid)}.`);
  }
  if (problems.imageless.length) {
    parts.push(`Network or server problem on: ${listBooks(problems.imageless)}.`);
  }

  if (abortKind === 'ratelimit') {
    parts.push('Open Library is limiting requests right now, so the remaining books were not searched. Wait a few minutes and click Generate Book Grid again. Covers already found are saved.');
  } else if (abortKind) {
    parts.push('Open Library could not be reached (this can be a network problem, or Open Library temporarily limiting requests), so the remaining books were not searched. Check your connection and try again in a few minutes. Covers already found are saved.');
  } else if (problems.imageless.length) {
    parts.push('Please try again in a few minutes.');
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

    const problems = { notfound: [], nocover: [], invalid: [], imageless: [] };
    let found = 0;
    let abortKind = null;
    let consecutiveFailures = 0;

    // Look up covers one at a time (searches are spaced out automatically)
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
        }

        if (result.status === 'ratelimit') {
          abortKind = 'ratelimit';
          problems.imageless.push(entry);
        } else if (['network', 'timeout', 'server'].includes(result.status)) {
          problems.imageless.push(entry);
          consecutiveFailures++;
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) abortKind = result.status;
        } else {
          consecutiveFailures = 0;
          if (result.status === 'ok') found++;
          else if (problems[result.status]) problems[result.status].push(entry);
        }
      }

      bookGrid.appendChild(createBookCover(result, entry.line));
    }

    // Show output
    generateBtn.disabled = false;
    if (found === entries.length) {
      progress.classList.remove('active');
    } else {
      setProgress(buildSummary(entries.length, found, problems, abortKind));
    }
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

// Event listener
generateBtn.addEventListener('click', generateGrid);

// Ctrl+Enter (or Cmd+Enter) in the textarea also generates the grid
bookInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    generateBtn.click();
  }
});
