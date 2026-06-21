/**
 * RomajiTranslator — Translates Japanese Kanji/Hiragana/Katakana characters
 * into Romaji using Google Translate's unofficial Transliteration API.
 */

/**
 * Checks if a string contains CJKK (Chinese, Japanese, Korean) characters.
 * @param {string} text 
 * @returns {boolean}
 */
export function hasCJKK(text) {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/.test(text);
}

/**
 * Detect overall CJKK language (ja, zh-CN, or ko) of the lyrics block.
 * If there is Hangul, it is classified as 'ko'.
 * If there is Hiragana or Katakana, it is classified as 'ja'.
 * If there are CJK characters but no Hangul/Hiragana/Katakana, it is 'zh-CN'.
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
  }
  return null;
}

/**
 * Fetch Romaji translation from Google Translate API for a given text.
 * @param {string} text - The input Japanese text
 * @returns {Promise<string|null>} Romaji representation or null on failure
 */
export async function fetchRomaji(text, lang = 'auto') {
  if (!text || text.trim() === '') return '';
  
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${lang}&tl=en&dt=rm&q=${encodeURIComponent(text)}`;
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const json = await response.json();
    if (json && json[0]) {
      // Reconstruct Romaji string from Google's response segments
      return json[0]
        .map(segment => (segment && segment[3]) ? segment[3] : '')
        .join('')
        .trim();
    }
    return null;
  } catch (err) {
    console.error('[RomajiTranslator] Error fetching Romaji:', err);
    return null;
  }
}

/**
 * Transliterate synced LRC lyrics (preserving timestamps)
 * @param {string} lrcText - Original LRC lyrics with timestamps
 * @returns {Promise<string>} Romaji transliterated LRC lyrics or original if failed
 */
export async function transliterateLRC(lrcText) {
  if (!lrcText) return lrcText;

  const lines = lrcText.split('\n');
  const parsedLines = [];
  const textsToTranslate = [];

  // Match standard LRC timestamp e.g. [01:23.45]
  const lrcRegex = /^(\[(\d{1,2}):(\d{2})\.(\d{2,3})\])\s*(.*)/;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const match = rawLine.match(lrcRegex);
    if (match) {
      const timestamp = match[1];
      const text = match[5].trim();
      parsedLines.push({ type: 'lrc', timestamp, text, originalLine: rawLine });
      // Only translate if the line contains CJKK characters to avoid mangling English/Romaji lines
      if (text.length > 0 && hasCJKK(text)) {
        textsToTranslate.push({ index: parsedLines.length - 1, text });
      }
    } else {
      parsedLines.push({ type: 'other', originalLine: rawLine });
    }
  }

  if (textsToTranslate.length === 0) {
    console.log('[RomajiTranslator] Synced lyrics do not contain Japanese, Chinese or Korean. Skipping transliteration.');
    return lrcText;
  }

  // Join lines with pipe ' | ' to do single batch translation
  const joinedText = textsToTranslate.map(item => item.text).join(' | ');
  const lang = detectSongLanguage(joinedText) || 'auto';

  let langLabel = 'Japanese (Romaji)';
  if (lang === 'zh-CN') langLabel = 'Chinese (Pinyin)';
  else if (lang === 'ko') langLabel = 'Korean (Romanized)';

  console.log(`[RomajiTranslator] Translating ${textsToTranslate.length} lines of synced ${langLabel} lyrics...`);
  const romajiResult = await fetchRomaji(joinedText, lang);
  if (!romajiResult) {
    console.warn('[RomajiTranslator] API failed. Falling back to original Kanji.');
    return lrcText;
  }

  // Split results by pipe
  const translatedTexts = romajiResult.split(/\s*\|\s*/);

  // Safeguard check: If Google's translation didn't preserve the separator count, abort
  if (translatedTexts.length !== textsToTranslate.length) {
    console.warn(`[RomajiTranslator] Line mismatch: expected ${textsToTranslate.length}, got ${translatedTexts.length}. Falling back to original Kanji.`);
    return lrcText;
  }

  // Map translations back to parsedLines
  for (let i = 0; i < textsToTranslate.length; i++) {
    const item = textsToTranslate[i];
    parsedLines[item.index].text = translatedTexts[i].trim();
  }

  // Rebuild the LRC string
  return parsedLines.map(line => {
    if (line.type === 'lrc') {
      return `${line.timestamp} ${line.text}`;
    }
    return line.originalLine;
  }).join('\n');
}

/**
 * Transliterate plain (unsynced) lyrics line by line using batch request
 * @param {string} plainText - Original plain lyrics
 * @returns {Promise<string>} Romaji transliterated plain lyrics or original if failed
 */
export async function transliteratePlain(plainText) {
  if (!plainText) return plainText;

  const lines = plainText.split('\n');
  const parsedLines = [];
  const textsToTranslate = [];

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    parsedLines.push({ text, originalLine: lines[i] });
    // Only translate if the line contains CJKK characters to avoid mangling English/Romaji lines
    if (text.length > 0 && hasCJKK(text)) {
      textsToTranslate.push({ index: parsedLines.length - 1, text });
    }
  }

  if (textsToTranslate.length === 0) {
    console.log('[RomajiTranslator] Plain lyrics do not contain Japanese, Chinese or Korean. Skipping transliteration.');
    return plainText;
  }

  const joinedText = textsToTranslate.map(item => item.text).join(' | ');
  const lang = detectSongLanguage(joinedText) || 'auto';

  let langLabel = 'Japanese (Romaji)';
  if (lang === 'zh-CN') langLabel = 'Chinese (Pinyin)';
  else if (lang === 'ko') langLabel = 'Korean (Romanized)';

  console.log(`[RomajiTranslator] Translating ${textsToTranslate.length} lines of plain ${langLabel} lyrics...`);
  const romajiResult = await fetchRomaji(joinedText, lang);
  if (!romajiResult) {
    console.warn('[RomajiTranslator] API failed. Falling back to original Kanji.');
    return plainText;
  }

  const translatedTexts = romajiResult.split(/\s*\|\s*/);

  // Safeguard check
  if (translatedTexts.length !== textsToTranslate.length) {
    console.warn(`[RomajiTranslator] Line mismatch: expected ${textsToTranslate.length}, got ${translatedTexts.length}. Falling back to original Kanji.`);
    return plainText;
  }

  // Map translations back
  for (let i = 0; i < textsToTranslate.length; i++) {
    const item = textsToTranslate[i];
    parsedLines[item.index].text = translatedTexts[i].trim();
  }

  return parsedLines.map(line => line.text).join('\n');
}
