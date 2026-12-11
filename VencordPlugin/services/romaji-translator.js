/**
 * RomajiTranslator & Lyrics Translation Engine
 * - Russian / Cyrillic script -> Instant deterministic phonetic romanization (BGN/PCGN readable standard)
 * - Japanese (Kanji/Kana), Chinese (Hanzi), Korean (Hangul) -> Google Translate transliteration (dt=rm)
 * - Full Lyrics Meaning Translation -> Indonesian ('id') or English ('en') with deduplicated batching
 *   and guaranteed 1-to-1 line alignment (dt=t)
 */

const CHUNK_SIZE = 12;
const MAX_ROMAJI_ENCODED_LEN = 1400;
const TRANSLATE_CHUNK_SIZE = 25;

const CJKK_REGEX = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/;
const CYRILLIC_REGEX = /[\u0400-\u04ff\u0500-\u052f]/;
const CYRILLIC_LETTER_REGEX = /[\u0400-\u04ff\u0500-\u052f]/i;

const CYRILLIC_VOWELS = new Set([
  'а', 'е', 'ё', 'и', 'о', 'у', 'ы', 'э', 'ю', 'я',
  'і', 'ї', 'є', 'ѣ', 'ә', 'ө', 'ұ', 'ү'
]);

const HUSHING_CONSONANTS = new Set(['ж', 'ч', 'ш', 'щ']);
const SIGN_CHARS = new Set(['ь', 'ъ']);

const CYRILLIC_BASE_MAP = {
  'а': 'a',
  'б': 'b',
  'в': 'v',
  'г': 'g',
  'д': 'd',
  'ж': 'zh',
  'з': 'z',
  'и': 'i',
  'й': 'y',
  'к': 'k',
  'л': 'l',
  'м': 'm',
  'н': 'n',
  'о': 'o',
  'п': 'p',
  'р': 'r',
  'с': 's',
  'т': 't',
  'у': 'u',
  'ф': 'f',
  'х': 'kh',
  'ц': 'ts',
  'ч': 'ch',
  'ш': 'sh',
  'щ': 'shch',
  'ъ': '',
  'ы': 'y',
  'ь': '',
  'э': 'e',
  'ю': 'yu',
  'я': 'ya',
  // Extended Slavic & CIS Cyrillic characters occasionally present in Russian-sphere tracks
  'і': 'i',
  'ї': 'yi',
  'є': 'ye',
  'ґ': 'g',
  'ў': 'u',
  'ѣ': 'ye',
  'ѳ': 'f',
  'ѵ': 'i',
  'ә': 'a',
  'ғ': 'gh',
  'қ': 'q',
  'ң': 'ng',
  'ө': 'o',
  'ұ': 'u',
  'ү': 'u',
  'һ': 'h'
};

const REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

/**
 * Checks if a string contains CJKK (Chinese, Japanese, Korean) characters.
 * @param {string} text
 * @returns {boolean}
 */
export function hasCJKK(text) {
  return CJKK_REGEX.test(text);
}

/**
 * Checks if a string contains Russian / Cyrillic characters.
 * @param {string} text
 * @returns {boolean}
 */
export function hasCyrillic(text) {
  return CYRILLIC_REGEX.test(text);
}

function isCyrillicLetter(ch) {
  return !!ch && CYRILLIC_LETTER_REGEX.test(ch);
}

function isCyrillicUpper(ch) {
  return isCyrillicLetter(ch) && ch === ch.toUpperCase() && ch !== ch.toLowerCase();
}

function isCyrillicLower(ch) {
  return isCyrillicLetter(ch) && ch === ch.toLowerCase() && ch !== ch.toUpperCase();
}

/**
 * Romanize Russian / Cyrillic text into clean, natural Latin script while preserving
 * non-Cyrillic characters, punctuation, and capitalization (Title Case vs ALL CAPS).
 * @param {string} text
 * @returns {string}
 */
export function romanizeCyrillic(text) {
  if (!text || !hasCyrillic(text)) return text;

  let lineHasUpper = false;
  let lineHasLower = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (isCyrillicUpper(ch)) lineHasUpper = true;
    else if (isCyrillicLower(ch)) lineHasLower = true;
    if (lineHasUpper && lineHasLower) break;
  }
  const isAllCapsLine = lineHasUpper && !lineHasLower;

  let out = '';

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!isCyrillicLetter(ch)) {
      out += ch;
      continue;
    }

    const lower = ch.toLowerCase();
    const isUpper = isCyrillicUpper(ch);

    const prevCh = i > 0 ? text[i - 1] : '';
    const nextCh = i + 1 < text.length ? text[i + 1] : '';
    const prevIsCyr = isCyrillicLetter(prevCh);
    const nextIsCyr = isCyrillicLetter(nextCh);
    const prevLower = prevIsCyr ? prevCh.toLowerCase() : '';

    let mapped;

    if (lower === 'е') {
      if (!prevIsCyr || CYRILLIC_VOWELS.has(prevLower) || SIGN_CHARS.has(prevLower)) {
        mapped = 'ye';
      } else {
        mapped = 'e';
      }
    } else if (lower === 'ё') {
      mapped = HUSHING_CONSONANTS.has(prevLower) ? 'o' : 'yo';
    } else if (lower === 'и') {
      mapped = prevLower === 'ь' ? 'yi' : 'i';
    } else if (Object.prototype.hasOwnProperty.call(CYRILLIC_BASE_MAP, lower)) {
      mapped = CYRILLIC_BASE_MAP[lower];
    } else {
      mapped = ch;
    }

    if (!mapped) continue;

    if (!isUpper) {
      out += mapped;
    } else if (mapped.length === 1) {
      out += mapped.toUpperCase();
    } else {
      const wordAllCaps =
        isAllCapsLine ||
        (nextIsCyr && isCyrillicUpper(nextCh)) ||
        (!nextIsCyr && prevIsCyr && isCyrillicUpper(prevCh));

      out += wordAllCaps
        ? mapped.toUpperCase()
        : mapped[0].toUpperCase() + mapped.slice(1);
    }
  }

  return out;
}

/**
 * Detect overall CJKK/Cyrillic language (ja, zh-CN, ko, or ru) of the lyrics block.
 */
export function detectSongLanguage(text) {
  const hasHangul = /[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/.test(text);
  const hasKana = /[\u3040-\u309f\u30a0-\u30ff\uff66-\uff9f]/.test(text);
  const hasCJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(text);

  if (hasHangul) {
    return 'ko';
  } else if (hasKana) {
    return 'ja';
  } else if (hasCJK) {
    return 'zh-CN';
  } else if (hasCyrillic(text)) {
    return 'ru';
  }
  return null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Fetch Romaji transliteration from Google Translate API for a given text.
 * Retries transient network / rate-limit errors automatically.
 * @param {string} text - The input CJKK text
 * @param {string} lang - Source language code
 * @param {number} retries - Number of retry attempts on transient failure
 * @returns {Promise<string|null>} Romanized representation or null on failure
 */
export async function fetchRomaji(text, lang = 'auto', retries = 2) {
  if (!text || text.trim() === '') return '';

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(lang)}&tl=en&dt=rm&q=${encodeURIComponent(text)}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, { headers: REQUEST_HEADERS });

      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < retries) {
          await sleep(250 * (attempt + 1));
          continue;
        }
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json();
      if (json && Array.isArray(json[0])) {
        const result = json[0]
          .map(segment => (segment && typeof segment[3] === 'string') ? segment[3] : '')
          .join('')
          .trim();
        if (result) return result;
      }
      return null;
    } catch (err) {
      if (attempt < retries) {
        await sleep(250 * (attempt + 1));
        continue;
      }
      console.error('[RomajiTranslator] Error fetching Romaji:', err);
      return null;
    }
  }

  return null;
}

/**
 * Build URL-safe chunks bounded by both CHUNK_SIZE and MAX_ROMAJI_ENCODED_LEN
 * so long CJK lines never hit GET URL limits.
 */
function buildRomajiChunks(uniqueLines) {
  const chunks = [];
  let current = [];
  let currentEncodedLen = 0;

  for (const line of uniqueLines) {
    const clean = line.replace(/\r?\n/g, ' ').trim();
    const encodedLen = encodeURIComponent(clean).length + 3; // +3 for %0A

    if (
      current.length > 0 &&
      (current.length >= CHUNK_SIZE || currentEncodedLen + encodedLen > MAX_ROMAJI_ENCODED_LEN)
    ) {
      chunks.push(current);
      current = [];
      currentEncodedLen = 0;
    }

    current.push(clean);
    currentEncodedLen += encodedLen;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

/**
 * Transliterate a single chunk using newline separation, with guaranteed
 * per-line fallback if the batch fails or line count mismatches.
 */
async function fetchRomajiChunk(linesChunk, lang) {
  if (!linesChunk || linesChunk.length === 0) return [];

  if (linesChunk.length === 1) {
    const single = await fetchRomaji(linesChunk[0], lang);
    return [single || ''];
  }

  const joined = linesChunk.join('\n');
  const romajiResult = await fetchRomaji(joined, lang);

  if (romajiResult) {
    const parts = romajiResult.split(/\r?\n/).map(p => p.trim());
    if (parts.length === linesChunk.length && parts.every(p => p.length > 0)) {
      return parts;
    }
    console.warn(`[RomajiTranslator] Batch line mismatch (expected ${linesChunk.length}, got ${parts.length}); falling back per-line.`);
  } else {
    console.warn(`[RomajiTranslator] Batch chunk of ${linesChunk.length} lines failed; falling back per-line.`);
  }

  // Per-line fallback in small parallel batches of 4 to avoid rate limits
  const results = new Array(linesChunk.length).fill('');
  const concurrency = 4;
  for (let i = 0; i < linesChunk.length; i += concurrency) {
    const slice = linesChunk.slice(i, i + concurrency);
    const out = await Promise.all(slice.map(line => fetchRomaji(line, lang, 1)));
    for (let j = 0; j < out.length; j++) {
      results[i + j] = out[j] ? out[j].trim() : '';
    }
  }
  return results;
}

/**
 * Transliterate an array of { index, text } items with deduplication,
 * URL-safe newline batching, retries, and per-line fallback.
 */
async function transliterateItemsInChunks(items, lang) {
  const translatedMap = new Map();
  const uniqueList = [];
  const uniqueSet = new Set();

  for (const item of items) {
    const key = item.text.replace(/\r?\n/g, ' ').trim();
    if (key && !uniqueSet.has(key)) {
      uniqueSet.add(key);
      uniqueList.push(key);
    }
  }

  if (uniqueList.length === 0) return translatedMap;

  const romajiCache = new Map();
  const chunks = buildRomajiChunks(uniqueList);

  for (const chunk of chunks) {
    const romanizedChunk = await fetchRomajiChunk(chunk, lang);
    for (let j = 0; j < chunk.length; j++) {
      if (romanizedChunk[j]) {
        romajiCache.set(chunk[j], romanizedChunk[j]);
      }
    }
  }

  for (const item of items) {
    const key = item.text.replace(/\r?\n/g, ' ').trim();
    const romanized = romajiCache.get(key);
    if (romanized) {
      translatedMap.set(item.index, romanized);
    }
  }

  return translatedMap;
}

/**
 * Transliterate synced LRC lyrics (preserving timestamps).
 * Supports Russian (Cyrillic), Japanese, Chinese, and Korean.
 */
export async function transliterateLRC(lrcText) {
  if (!lrcText) return lrcText;

  const lines = lrcText.split('\n');
  const parsedLines = [];
  const cjkkItems = [];
  let cyrillicLineCount = 0;

  const lrcRegex = /^((?:\[\d{1,2}:\d{2}(?:[\.:]\d{1,3})?\])+)\s*(.*)/;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const match = rawLine.match(lrcRegex);
    if (match) {
      const timestamp = match[1];
      let text = match[2].trim();

      if (text.length > 0 && hasCyrillic(text)) {
        text = romanizeCyrillic(text);
        cyrillicLineCount++;
      }

      parsedLines.push({ type: 'lrc', timestamp, text, originalLine: rawLine });

      if (text.length > 0 && hasCJKK(text)) {
        cjkkItems.push({ index: parsedLines.length - 1, text });
      }
    } else {
      parsedLines.push({ type: 'other', originalLine: rawLine });
    }
  }

  if (cyrillicLineCount > 0) {
    console.log(`[RomajiTranslator] Romanized ${cyrillicLineCount} lines of synced Russian (Cyrillic) lyrics.`);
  }

  if (cjkkItems.length > 0) {
    const sampleText = cjkkItems.map(item => item.text).join(' ');
    const lang = detectSongLanguage(sampleText) || 'auto';

    let langLabel = 'Japanese (Romaji)';
    if (lang === 'zh-CN') langLabel = 'Chinese (Pinyin)';
    else if (lang === 'ko') langLabel = 'Korean (Romanized)';

    console.log(`[RomajiTranslator] Translating ${cjkkItems.length} lines of synced ${langLabel} lyrics...`);
    const translatedMap = await transliterateItemsInChunks(cjkkItems, lang);

    for (const [idx, translated] of translatedMap.entries()) {
      parsedLines[idx].text = translated;
    }
  }

  if (cyrillicLineCount === 0 && cjkkItems.length === 0) {
    return lrcText;
  }

  return parsedLines.map(line => {
    if (line.type === 'lrc') {
      return `${line.timestamp} ${line.text}`;
    }
    return line.originalLine;
  }).join('\n');
}

/**
 * Transliterate plain (unsynced) lyrics line by line.
 * Supports Russian (Cyrillic), Japanese, Chinese, and Korean.
 */
export async function transliteratePlain(plainText) {
  if (!plainText) return plainText;

  const lines = plainText.split('\n');
  const parsedLines = [];
  const cjkkItems = [];
  let cyrillicLineCount = 0;

  for (let i = 0; i < lines.length; i++) {
    let text = lines[i].trim();

    if (text.length > 0 && hasCyrillic(text)) {
      text = romanizeCyrillic(text);
      cyrillicLineCount++;
    }

    parsedLines.push({ text, originalLine: lines[i] });

    if (text.length > 0 && hasCJKK(text)) {
      cjkkItems.push({ index: parsedLines.length - 1, text });
    }
  }

  if (cyrillicLineCount > 0) {
    console.log(`[RomajiTranslator] Romanized ${cyrillicLineCount} lines of plain Russian (Cyrillic) lyrics.`);
  }

  if (cjkkItems.length > 0) {
    const sampleText = cjkkItems.map(item => item.text).join(' ');
    const lang = detectSongLanguage(sampleText) || 'auto';

    let langLabel = 'Japanese (Romaji)';
    if (lang === 'zh-CN') langLabel = 'Chinese (Pinyin)';
    else if (lang === 'ko') langLabel = 'Korean (Romanized)';

    console.log(`[RomajiTranslator] Translating ${cjkkItems.length} lines of plain ${langLabel} lyrics...`);
    const translatedMap = await transliterateItemsInChunks(cjkkItems, lang);

    for (const [idx, translated] of translatedMap.entries()) {
      parsedLines[idx].text = translated;
    }
  }

  if (cyrillicLineCount === 0 && cjkkItems.length === 0) {
    return plainText;
  }

  return parsedLines.map(line => line.text).join('\n');
}

// ════════════════════════════════════════════════════════════════════════
// LYRICS MEANING TRANSLATION ENGINE (INDONESIAN 'id' & ENGLISH 'en')
// ════════════════════════════════════════════════════════════════════════

async function fetchSingleTranslation(text, targetLang) {
  if (!text || !text.trim()) return '';
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
    const response = await fetch(url, { headers: REQUEST_HEADERS });
    if (!response.ok) return null;
    const json = await response.json();
    if (!json || !Array.isArray(json[0])) return null;
    return json[0]
      .map(seg => (seg && typeof seg[0] === 'string') ? seg[0] : '')
      .join('')
      .trim();
  } catch (err) {
    console.error('[LyricsTranslator] Single line translation error:', err);
    return null;
  }
}

async function fetchChunkTranslation(linesChunk, targetLang) {
  if (!linesChunk || linesChunk.length === 0) return [];
  const joined = linesChunk.map(l => l.replace(/\r?\n/g, ' ').trim()).join('\n');

  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(joined)}`;
    const response = await fetch(url, { headers: REQUEST_HEADERS });
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const json = await response.json();
    if (json && Array.isArray(json[0])) {
      const fullTranslated = json[0]
        .map(seg => (seg && typeof seg[0] === 'string') ? seg[0] : '')
        .join('');
      const parts = fullTranslated.split('\n').map(p => p.trim());

      if (parts.length === linesChunk.length) {
        return parts;
      }
    }
  } catch (err) {
    console.warn('[LyricsTranslator] Batch chunk failed, retrying per-line:', err);
  }

  // Guaranteed 1-to-1 fallback if newline count ever differed
  const perLine = await Promise.all(
    linesChunk.map(line => fetchSingleTranslation(line, targetLang))
  );
  return perLine.map((res, idx) => (res && res.trim()) ? res.trim() : linesChunk[idx]);
}

/**
 * Translate an array of lyric strings into targetLang ('id' or 'en').
 * Deduplicates repeated chorus lines so requests are fast and consistent.
 * @param {string[]} rawTexts
 * @param {'id'|'en'} targetLang
 * @returns {Promise<string[]>}
 */
export async function translateLines(rawTexts, targetLang) {
  if (!Array.isArray(rawTexts) || rawTexts.length === 0) return [];
  if (targetLang !== 'id' && targetLang !== 'en') return [...rawTexts];

  const uniqueList = [];
  const uniqueSet = new Set();

  for (const raw of rawTexts) {
    const trimmed = (raw || '').trim();
    if (trimmed && !uniqueSet.has(trimmed)) {
      uniqueSet.add(trimmed);
      uniqueList.push(trimmed);
    }
  }

  if (uniqueList.length === 0) return [...rawTexts];

  const translationCache = new Map();

  for (let start = 0; start < uniqueList.length; start += TRANSLATE_CHUNK_SIZE) {
    const chunk = uniqueList.slice(start, start + TRANSLATE_CHUNK_SIZE);
    const translatedChunk = await fetchChunkTranslation(chunk, targetLang);
    for (let j = 0; j < chunk.length; j++) {
      translationCache.set(chunk[j], translatedChunk[j] || chunk[j]);
    }
  }

  return rawTexts.map(raw => {
    const trimmed = (raw || '').trim();
    if (!trimmed) return '';
    return translationCache.get(trimmed) || trimmed;
  });
}

/**
 * Translate synced LRC lyrics into Indonesian ('id') or English ('en'),
 * preserving 100% of original timestamps for exact synchronization.
 * @param {string} lrcText - Original (un-romanized) LRC text
 * @param {'id'|'en'} targetLang
 * @returns {Promise<string>}
 */
export async function translateLRC(lrcText, targetLang) {
  if (!lrcText || (targetLang !== 'id' && targetLang !== 'en')) return lrcText;

  const lines = lrcText.split('\n');
  const parsedLines = [];
  const lrcIndices = [];
  const lrcTexts = [];

  const lrcRegex = /^((?:\[\d{1,2}:\d{2}(?:[\.:]\d{1,3})?\])+)\s*(.*)/;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const match = rawLine.match(lrcRegex);
    if (match) {
      const timestamp = match[1];
      const text = match[2].trim();
      parsedLines.push({ type: 'lrc', timestamp, text, originalLine: rawLine });
      if (text.length > 0) {
        lrcIndices.push(parsedLines.length - 1);
        lrcTexts.push(text);
      }
    } else {
      parsedLines.push({ type: 'other', originalLine: rawLine });
    }
  }

  if (lrcTexts.length === 0) return lrcText;

  const langName = targetLang === 'id' ? 'Indonesian' : 'English';
  console.log(`[LyricsTranslator] Translating ${lrcTexts.length} synced lines to ${langName}...`);

  const translatedTexts = await translateLines(lrcTexts, targetLang);
  for (let k = 0; k < lrcIndices.length; k++) {
    const lineIdx = lrcIndices[k];
    parsedLines[lineIdx].text = translatedTexts[k] || parsedLines[lineIdx].text;
  }

  return parsedLines.map(line => {
    if (line.type === 'lrc') {
      return `${line.timestamp} ${line.text}`;
    }
    return line.originalLine;
  }).join('\n');
}

/**
 * Translate plain (unsynced) lyrics into Indonesian ('id') or English ('en').
 * @param {string} plainText - Original (un-romanized) plain lyrics
 * @param {'id'|'en'} targetLang
 * @returns {Promise<string>}
 */
export async function translatePlain(plainText, targetLang) {
  if (!plainText || (targetLang !== 'id' && targetLang !== 'en')) return plainText;

  const lines = plainText.split('\n').map(l => l.trim());
  const nonEmptyIndices = [];
  const nonEmptyTexts = [];

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      nonEmptyIndices.push(i);
      nonEmptyTexts.push(lines[i]);
    }
  }

  if (nonEmptyTexts.length === 0) return plainText;

  const langName = targetLang === 'id' ? 'Indonesian' : 'English';
  console.log(`[LyricsTranslator] Translating ${nonEmptyTexts.length} plain lines to ${langName}...`);

  const translatedTexts = await translateLines(nonEmptyTexts, targetLang);
  const out = [...lines];
  for (let k = 0; k < nonEmptyIndices.length; k++) {
    out[nonEmptyIndices[k]] = translatedTexts[k] || out[nonEmptyIndices[k]];
  }

  return out.join('\n');
}
