// TTS voice, accent and pace directions shared by the app's in-browser generation
// (src/gemini.js) and the prerecorded-clip pipeline (scripts/generate-audio.js), so
// clips from either sound the same. Changing a direction here changes the prompt
// for both: bump PROMPT_VERSION in the script to regenerate the prerecorded clips.

export const TTS_MODEL = 'gemini-3.8-flash-tts';
export const TTS_VOICE = 'Zephyr';

export function firstVariant(text) {
  return text.split('/').map(s => s.trim()).find(Boolean) || text;
}

// Pattern words like 又……又…… become 又，又 so the gaps are a short comma pause.
// Parenthesized alternates like 哪里 (哪儿) are dropped, as the pinyin covers only the first.
export function speakableText(text) {
  return firstVariant(text)
    .replace(/\s*[(（][^)）]*[)）]\s*/g, '')
    .replace(/[…]+/g, '，')
    .replace(/^[，\s]+|[，\s]+$/g, '')
    .replace(/，+/g, '，');
}

export function speakablePinyin(pinyin) {
  return firstVariant(pinyin).replace(/\s*(\.\.\.|…)+\s*/g, ', ').replace(/^[,\s]+|[,\s]+$/g, '');
}

// For text with no word/sentence label: sentences have punctuation or run longer
// than a word. Takes the text as written, before speakableText turns pattern gaps
// into commas.
export function guessTtsKind(text) {
  const hanCount = [...text].filter(ch => /\p{Script=Han}/u.test(ch)).length;
  return /[。？！，、；：?!,.]/.test(text) || hanCount > 4 ? 'sentence' : 'word';
}

const ACCENT = 'Accent: Standard Mandarin (Putonghua) as heard on recordings for beginner language textbooks. No regional or Beijing colloquial features.';
const NO_ERHUA = 'No erhua (儿化): never add an r-sound to the end of a syllable unless the character 儿 is written in the transcript (say 聊天 liáo tiān, not liáo tiānr).';
const pronunciation = pinyin => pinyin && `Pronunciation: Follow this pinyin exactly, including neutral tones: ${pinyin}`;

const DIRECTIONS = {
  word: {
    role: 'A professional Mandarin teacher recording vocabulary for a language textbook.',
    notes: pinyin => [
      ACCENT,
      NO_ERHUA,
      'Delivery: Say the word once, clearly, as one smooth connected word (not syllable by syllable), as if presenting it to a beginner. Full tones clearly articulated; neutral-tone syllables short and light. Calm, steady, neutral tone of voice, not expressive.',
      'Pace: Slow and deliberate, the same pace for every word in the series. If the transcript contains a comma, it marks a slot in a grammar pattern: leave a short, even pause there.',
      pronunciation(pinyin),
    ],
  },
  sentence: {
    // Pace leads the style: as a later line, wording about speed was mostly ignored
    pace: 'Speak a little slower than normal conversation, unhurried.',
    role: 'A professional Mandarin teacher recording example sentences for a language textbook.',
    notes: pinyin => [
      ACCENT,
      NO_ERHUA,
      'Delivery: Natural connected speech with correct tone sandhi, clearly enunciated for a beginner. Calm, steady, neutral tone of voice, not dramatic. Questions keep a natural question intonation. Short natural pauses at commas only. No hesitations or filler sounds.',
      pronunciation(pinyin),
    ],
  },
};

// Gemini 3.8+ TTS treats the text part as a verbatim transcript and may read inline
// directions aloud, so directions go in the part's speechMetadata.style instead.
// Earlier models take everything as one prompt with the transcript at the end.
export function usesSpeechMetadata(model) {
  const version = model.match(/^gemini-(\d+(?:\.\d+)?)/)?.[1];
  return Number(version) >= 3.8;
}

// text should already be speakableText and pinyin speakablePinyin; pinyin may be omitted
export function ttsRequestParts({ kind, text, pinyin }, model = TTS_MODEL) {
  const { pace, role, notes } = DIRECTIONS[kind];
  const lines = notes(pinyin);
  if (usesSpeechMetadata(model)) {
    return [{ text, speechMetadata: { style: [pace, role, ...lines].filter(Boolean).join('\n') } }];
  }
  const once = kind === 'word' ? 'Speak only the transcript.' : 'Speak only the transcript, once.';
  return [{
    text: `# AUDIO PROFILE\n${role}\n\n# DIRECTOR'S NOTES\n${[pace, ...lines].filter(Boolean).join('\n')}\n`
      + `${once} Do not add, repeat or read out anything else.\n\n# TRANSCRIPT\n${text}`,
  }];
}
