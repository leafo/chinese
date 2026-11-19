#!/usr/bin/env node
// Generates standardized TTS clips for collection words and sentences.
//
// Pipeline per item: build a fixed prompt (with pinyin) -> Gemini TTS -> trim
// silence -> retry if the speaking rate is far off target or the take is too quiet
// -> keep the raw take in raw/ -> time-stretch to the target rate -> gain to a
// fixed loudness with a peak limiter -> fixed padding -> mp3.
//
// Usage:
//   node --env-file=.env scripts/generate-audio.js [--out DIR] [--model NAME] [--force] [--install] [--chapter N]... [ITEM...]
// ITEM is an item's traditional text, simplified text, or audio key (e.g. ni3ha3o).
// With no ITEM or --chapter, nothing is generated.
// --install copies the selected clips into dist/collections/audio, updates the
// audio_clips records of the chapters they belong to, and regenerates the manifest.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const COLLECTIONS_DIR = path.join(ROOT, 'dist', 'collections');

const DEFAULT_MODEL = 'gemini-3.8-flash-tts';
const VOICE = 'Zephyr';
// Bump PROMPT_VERSION when the prompt or model changes (clips are regenerated) and
// PROCESS_VERSION when post-processing changes (kept raw takes are reprocessed)
const PROMPT_VERSION = 5;
const PROCESS_VERSION = 3;
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 4;

// Acceptable speaking rate in syllables per second of trimmed speech, set around
// where gemini-3.8-flash-tts naturally lands. Takes inside the range are left
// untouched; takes outside are regenerated, and the best one is stretched only as
// far as the nearest edge of the range, by at most MAX_STRETCH.
const RATE_RANGE = { word: [1.9, 2.6], sentence: [2.0, 2.6] };
// Single syllables are mostly vowel length, so they get a duration range in seconds instead
const SINGLE_SYLLABLE_RANGE = [0.55, 0.9];
// Neutral-tone particles said alone (吗, 吧, 个) are naturally short and shouldn't be drawn out
const NEUTRAL_SYLLABLE_RANGE = [0.2, 0.9];
// Time-stretching beyond about 10% is audible as smearing
const MAX_STRETCH = 0.1;
// Extra time allowed per pause inside the text (commas, sentence breaks, pattern gaps)
const PAUSE_SECONDS = 0.3;

const LOUDNESS_TARGET = -18;
const PEAK_LIMIT = -1.5;
// Takes quieter than this before normalization are retried
const MIN_TAKE_LOUDNESS = -32;
const LEAD_PAD_MS = 150;
const TAIL_PAD_MS = 250;
const SAMPLE_RATE = 24000;

const TONE_MAP = {
  'ā': 'a1', 'á': 'a2', 'ǎ': 'a3', 'à': 'a4',
  'ē': 'e1', 'é': 'e2', 'ě': 'e3', 'è': 'e4',
  'ī': 'i1', 'í': 'i2', 'ǐ': 'i3', 'ì': 'i4',
  'ō': 'o1', 'ó': 'o2', 'ǒ': 'o3', 'ò': 'o4',
  'ū': 'u1', 'ú': 'u2', 'ǔ': 'u3', 'ù': 'u4',
  'ǖ': 'v1', 'ǘ': 'v2', 'ǚ': 'v3', 'ǜ': 'v4', 'ü': 'v',
};

function firstVariant(text) {
  return text.split('/').map(s => s.trim()).find(Boolean) || text;
}

// Same as audioKey in src/audio.js: the key audio_clips records are stored under
function audioKey(pinyin) {
  return firstVariant(pinyin)
    .toLowerCase()
    .replace(/[^a-zA-Zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]/g, '');
}

// audioKey in the numbered form used for filenames
function audioFileKey(pinyin) {
  return audioKey(pinyin).replace(/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]/g, ch => TONE_MAP[ch]);
}

// Pattern words like 又……又…… become 又，又 so the gaps are a short comma pause.
// Parenthesized alternates like 哪里 (哪儿) are dropped, as the pinyin covers only the first.
function speakableText(text) {
  return firstVariant(text)
    .replace(/\s*[(（][^)）]*[)）]\s*/g, '')
    .replace(/[…]+/g, '，')
    .replace(/^[，\s]+|[，\s]+$/g, '')
    .replace(/，+/g, '，');
}

function speakablePinyin(pinyin) {
  return firstVariant(pinyin).replace(/\s*(\.\.\.|…)+\s*/g, ', ').replace(/^[,\s]+|[,\s]+$/g, '');
}

function countSyllables(text) {
  return [...text].filter(ch => /\p{Script=Han}/u.test(ch)).length;
}

function countPauses(text) {
  return (text.replace(/[，。？！、；：,.?!\s]+$/, '').match(/[，。？！、；：,.?!]+/g) || []).length;
}

// Shared delivery directions, so both request styles ask for the same performance
const DIRECTIONS = {
  word: {
    role: 'A professional Mandarin teacher recording vocabulary for a language textbook.',
    notes: pinyin => [
      'Accent: Standard Mandarin (Putonghua) as heard on recordings for beginner language textbooks. No regional or Beijing colloquial features.',
      'No erhua (儿化): never add an r-sound to the end of a syllable unless the character 儿 is written in the transcript (say 聊天 liáo tiān, not liáo tiānr).',
      'Delivery: Say the word once, clearly, as one smooth connected word (not syllable by syllable), as if presenting it to a beginner. Full tones clearly articulated; neutral-tone syllables short and light. Calm, steady, neutral tone of voice, not expressive.',
      'Pace: Slow and deliberate, the same pace for every word in the series. If the transcript contains a comma, it marks a slot in a grammar pattern: leave a short, even pause there.',
      `Pronunciation: Follow this pinyin exactly, including neutral tones: ${pinyin}`,
    ],
  },
  sentence: {
    // Pace leads the style: as a later line, wording about speed was mostly ignored
    pace: 'Speak a little slower than normal conversation, unhurried.',
    role: 'A professional Mandarin teacher recording example sentences for a language textbook.',
    notes: pinyin => [
      'Accent: Standard Mandarin (Putonghua) as heard on recordings for beginner language textbooks. No regional or Beijing colloquial features.',
      'No erhua (儿化): never add an r-sound to the end of a syllable unless the character 儿 is written in the transcript (say 聊天 liáo tiān, not liáo tiānr).',
      'Delivery: Natural connected speech with correct tone sandhi, clearly enunciated for a beginner. Calm, steady, neutral tone of voice, not dramatic. Questions keep a natural question intonation. Short natural pauses at commas only. No hesitations or filler sounds.',
      `Pronunciation: Follow this pinyin exactly, including neutral tones: ${pinyin}`,
    ],
  },
};

// Gemini 3.8+ TTS treats the text part as a verbatim transcript and may read inline
// directions aloud, so directions go in the part's speechMetadata.style instead.
// Earlier models take everything as one prompt with the transcript at the end.
function usesSpeechMetadata(model) {
  const version = model.match(/^gemini-(\d+(?:\.\d+)?)/)?.[1];
  return Number(version) >= 3.8;
}

function promptStyle(model) {
  return usesSpeechMetadata(model) ? 'speech-metadata' : 'inline';
}

function buildParts(item, model) {
  const { pace, role, notes } = DIRECTIONS[item.kind];
  const lines = notes(item.speakPinyin);
  if (usesSpeechMetadata(model)) {
    return [{ text: item.text, speechMetadata: { style: [pace, role, ...lines].filter(Boolean).join('\n') } }];
  }
  const once = item.kind === 'word' ? 'Speak only the transcript.' : 'Speak only the transcript, once.';
  return [{
    text: `# AUDIO PROFILE\n${role}\n\n# DIRECTOR'S NOTES\n${[pace, ...lines].filter(Boolean).join('\n')}\n`
      + `${once} Do not add, repeat or read out anything else.\n\n# TRANSCRIPT\n${item.text}`,
  }];
}

function loadItems() {
  const index = JSON.parse(fs.readFileSync(path.join(COLLECTIONS_DIR, 'index.json'), 'utf-8'));
  const items = [];
  for (const entry of index) {
    const data = JSON.parse(fs.readFileSync(path.join(COLLECTIONS_DIR, entry.file), 'utf-8'));
    const chapter = Number(entry.file.match(/(\d+)/)?.[1]);
    for (const [kind, list] of [['word', data.words], ['sentence', data.sentences || []]]) {
      for (const item of list) {
        const text = speakableText(item.simplified || item.traditional);
        items.push({
          kind,
          chapter,
          key: audioFileKey(item.pinyin),
          recordKey: audioKey(item.pinyin),
          file: entry.file,
          traditional: item.traditional,
          simplified: item.simplified,
          pinyin: item.pinyin,
          english: item.english,
          text,
          speakPinyin: speakablePinyin(item.pinyin),
          syllables: countSyllables(text),
          pauses: countPauses(text),
        });
      }
    }
  }
  return items;
}

async function callTts(parts, model) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set (run with --env-file=.env)');

  for (let retry = 0; ; retry++) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
        },
      }),
    });

    if ((response.status === 429 || response.status >= 500) && retry < 5) {
      const wait = 2000 * 2 ** retry;
      console.warn(`  HTTP ${response.status}, retrying in ${wait / 1000}s`);
      await new Promise(r => setTimeout(r, wait));
      continue;
    }
    if (!response.ok) throw new Error(`TTS HTTP ${response.status}: ${await response.text()}`);

    const data = await response.json();
    const candidate = data?.candidates?.[0];
    const inlineData = candidate?.content?.parts?.[0]?.inlineData;
    const audio = inlineData?.data;
    if (!audio) {
      if (retry < 5) continue;
      throw new Error(`TTS returned no audio (finishReason: ${candidate?.finishReason})`);
    }
    return { data: Buffer.from(audio, 'base64'), mimeType: inlineData.mimeType || '' };
  }
}

function runFfmpeg(args) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-y', ...args]);
  const stderr = result.stderr.toString();
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${stderr.slice(-2000)}`);
  return stderr;
}

function duration(file) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim());
}

const TRIM_FILTER = [
  'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.02',
  'areverse',
  'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05',
  'areverse',
].join(',');

// Older models return headerless PCM (audio/L16;codec=pcm;rate=24000). Newer ones
// return a whole WAV file with a trailing C2PA metadata chunk, which must be parsed
// as WAV: read as raw samples, the metadata plays as a burst of static.
function trimTake({ data, mimeType }, outFile) {
  const isWav = /audio\/(x-)?wav/i.test(mimeType) || data.subarray(0, 4).toString('latin1') === 'RIFF';
  const rate = mimeType.match(/rate=(\d+)/)?.[1] || String(SAMPLE_RATE);
  if (!isWav && !/audio\/l16/i.test(mimeType)) throw new Error(`Unexpected TTS audio format: ${mimeType}`);
  const input = `${outFile}.${isWav ? 'in.wav' : 'pcm'}`;
  fs.writeFileSync(input, data);
  try {
    const inputArgs = isWav ? ['-i', input] : ['-f', 's16le', '-ar', rate, '-ac', '1', '-i', input];
    runFfmpeg([...inputArgs, '-af', TRIM_FILTER, '-ar', String(SAMPLE_RATE), '-ac', '1', outFile]);
  } finally {
    fs.unlinkSync(input);
  }
}

// Shortest and longest acceptable speech duration for the item
function durationRange(item) {
  if (item.syllables <= 1) {
    return /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/.test(item.speakPinyin) ? SINGLE_SYLLABLE_RANGE : NEUTRAL_SYLLABLE_RANGE;
  }
  const [slowest, fastest] = RATE_RANGE[item.kind];
  const pauses = item.pauses * PAUSE_SECONDS;
  return [item.syllables / fastest + pauses, item.syllables / slowest + pauses];
}

// Tempo that moves the take to the nearest edge of the acceptable range (1 when
// already inside). >1 speeds the take up.
function tempoToRange(item, speech) {
  const [shortest, longest] = durationRange(item);
  if (speech > longest) return speech / longest;
  if (speech < shortest) return speech / shortest;
  return 1;
}

// Integrated loudness in LUFS. Only loudnorm's measurement is used: applying it is
// unreliable on clips shorter than its 3s window, so gain is set with volume instead.
// Integrated loudness is measured over 400ms blocks, so clips shorter than that read
// as -inf; looping the input for the measurement gives the same loudness, measurably.
const MIN_MEASURE_SECONDS = 1;

function measureLoudness(file, filterPrefix = '') {
  const loops = Math.max(0, Math.ceil(MIN_MEASURE_SECONDS / duration(file)) - 1);
  const stderr = runFfmpeg(['-stream_loop', String(loops), '-i', file, '-af', `${filterPrefix}loudnorm=print_format=json`, '-f', 'null', '-']);
  return Number(JSON.parse(stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1)).input_i);
}

function processTake(rawFile, outFile, item, speech) {
  const needed = tempoToRange(item, speech);
  const tempo = Math.min(Math.max(needed, 1 - MAX_STRETCH), 1 + MAX_STRETCH);
  const tempoFilter = Math.abs(tempo - 1) > 0.02 ? `atempo=${tempo.toFixed(4)},` : '';
  const gain = LOUDNESS_TARGET - measureLoudness(rawFile, tempoFilter);
  const filter = `${tempoFilter}volume=${gain.toFixed(2)}dB,`
    + `alimiter=limit=${(10 ** (PEAK_LIMIT / 20)).toFixed(4)}:level=false,`
    + `adelay=${LEAD_PAD_MS},apad=pad_dur=${TAIL_PAD_MS / 1000}`;
  runFfmpeg(['-i', rawFile, '-af', filter, '-ac', '1', '-ar', String(SAMPLE_RATE), '-q:a', '4', outFile]);

  return {
    processVersion: PROCESS_VERSION,
    tempo: Number(tempo.toFixed(3)),
    // False when the best take was further off than MAX_STRETCH can fix
    inRange: Math.abs(Math.log(needed / tempo)) < 0.001,
    gainDb: Number(gain.toFixed(1)),
    // Excludes the pause allowance, so it is comparable across items
    finalSyllablesPerSecond: item.syllables > 1
      ? Number((item.syllables / (speech / tempo - item.pauses * PAUSE_SECONDS)).toFixed(2))
      : null,
  };
}

async function generateTake(item, rawFile, model) {
  const parts = buildParts(item, model);

  let best = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const takeFile = `${rawFile}.take${attempt}.wav`;
    trimTake(await callTts(parts, model), takeFile);
    const speech = duration(takeFile);
    const loudness = measureLoudness(takeFile);
    // Very quiet takes are whispered or breathy and only ranked above nothing
    const off = Math.abs(Math.log(tempoToRange(item, speech))) + (loudness < MIN_TAKE_LOUDNESS ? 10 : 0);
    if (!best || off < best.off) {
      if (best) fs.unlinkSync(best.takeFile);
      best = { takeFile, speech, loudness, off, attempt };
    } else {
      fs.unlinkSync(takeFile);
    }
    if (off === 0) break;
  }

  fs.renameSync(best.takeFile, rawFile);
  return {
    promptVersion: PROMPT_VERSION,
    promptStyle: promptStyle(model),
    model,
    voice: VOICE,
    attempts: best.attempt,
    rawSpeechSeconds: Number(best.speech.toFixed(3)),
    rawLoudness: best.loudness,
    createdAt: new Date().toISOString(),
  };
}

// Regenerates when the prompt changed, and only reprocesses the kept raw take when
// just the processing changed, so tuning processing costs no API calls
async function buildItem(item, outDir, existing, { force, model }) {
  const rawFile = path.join(outDir, 'raw', `${item.key}.wav`);
  const needsTake = force || !existing || existing.promptVersion !== PROMPT_VERSION
    || existing.model !== model || (existing.promptStyle || 'inline') !== promptStyle(model)
    || existing.text !== item.text || !fs.existsSync(rawFile);
  const take = needsTake ? await generateTake(item, rawFile, model) : existing;
  const processed = processTake(rawFile, path.join(outDir, `${item.key}.mp3`), item, take.rawSpeechSeconds);
  return {
    key: item.key,
    kind: item.kind,
    text: item.text,
    pinyin: item.speakPinyin,
    ...take,
    ...processed,
  };
}

function parseArgs(argv) {
  const opts = { out: path.join(ROOT, '.audio-build'), force: false, model: DEFAULT_MODEL, chapters: [], items: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') opts.out = path.resolve(argv[++i]);
    else if (arg === '--force') opts.force = true;
    else if (arg === '--install') opts.install = true;
    else if (arg === '--model') opts.model = argv[++i];
    else if (arg === '--chapter') opts.chapters.push(Number(argv[++i]));
    else opts.items.push(arg);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const all = loadItems();

  const selected = new Map();
  for (const item of all) {
    if (opts.chapters.includes(item.chapter)) selected.set(item.key, item);
  }
  for (const query of opts.items) {
    const match = all.find(it => [it.key, it.traditional, it.simplified, firstVariant(it.traditional), firstVariant(it.simplified)].includes(query));
    if (!match) {
      console.error(`No item matches "${query}"`);
      process.exitCode = 1;
      continue;
    }
    selected.set(match.key, match);
  }

  if (selected.size === 0) {
    console.error('Nothing selected. Pass --chapter N or item texts/keys.');
    process.exit(1);
  }

  fs.mkdirSync(opts.out, { recursive: true });
  const metaFile = path.join(opts.out, 'audio-meta.json');
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf-8')) : {};

  // Homophones like 是/试 share a key and one clip, so a clip recorded from any of
  // them is current
  const textsByKey = new Map();
  for (const item of all) textsByKey.set(item.key, [...(textsByKey.get(item.key) || []), item.text]);

  fs.mkdirSync(path.join(opts.out, 'raw'), { recursive: true });
  const queue = [...selected.values()].filter(item => {
    const m = meta[item.key];
    return opts.force || !m || m.promptVersion !== PROMPT_VERSION || m.model !== opts.model || !textsByKey.get(item.key).includes(m.text)
      || (m.promptStyle || 'inline') !== promptStyle(opts.model) || m.processVersion !== PROCESS_VERSION
      || !fs.existsSync(path.join(opts.out, `${item.key}.mp3`));
  });
  console.log(`Building ${queue.length} of ${selected.size} selected clips into ${path.relative(ROOT, opts.out) || '.'}`);

  let done = 0;
  const worker = async () => {
    while (queue.length) {
      const item = queue.shift();
      try {
        meta[item.key] = await buildItem(item, opts.out, meta[item.key], opts);
        const m = meta[item.key];
        console.log(`[${++done}] ${item.text}  attempts=${m.attempts} tempo=${m.tempo}${m.inRange ? '' : ' OUT OF RANGE'} gain=${m.gainDb}dB${m.finalSyllablesPerSecond ? ` rate=${m.finalSyllablesPerSecond}` : ''}`);
      } catch (err) {
        done++;
        process.exitCode = 1;
        console.error(`FAILED ${item.text} (${item.key}): ${err.message}`);
      }
      fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n');
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (opts.install) {
    if (process.exitCode) {
      console.error('Not installing: some clips failed.');
      return;
    }
    install(all.filter(item => selected.has(item.key)), meta, opts.out);
  }
}

// An item that appears in several chapters gets a record in each.
function install(items, meta, out) {
  const audioDir = path.join(COLLECTIONS_DIR, 'audio');
  for (const key of new Set(items.map(item => item.key))) {
    fs.copyFileSync(path.join(out, `${key}.mp3`), path.join(audioDir, `${key}.mp3`));
  }

  for (const file of new Set(items.map(item => item.file))) {
    const collectionFile = path.join(COLLECTIONS_DIR, file);
    const data = JSON.parse(fs.readFileSync(collectionFile, 'utf-8'));
    const clips = data.audio_clips || [];
    for (const item of items.filter(it => it.file === file)) {
      const url = `collections/audio/${item.key}.mp3`;
      const fields = {
        mimeType: 'audio/mpeg',
        durationMs: Math.round(duration(path.join(audioDir, `${item.key}.mp3`)) * 1000),
        model: meta[item.key].model,
        voice: meta[item.key].voice,
      };
      const existing = clips.find(clip => clip.url === url);
      if (existing) Object.assign(existing, fields);
      else clips.push({ text: item.recordKey, ...fields, url });
    }
    data.audio_clips = clips;
    fs.writeFileSync(collectionFile, JSON.stringify(data, null, 2) + '\n');
  }

  execFileSync('node', [path.join(__dirname, 'generate-audio-manifest.js')], { stdio: 'inherit' });
  console.log(`Installed ${items.length} clips into ${new Set(items.map(item => item.file)).size} collection files`);
}

main();
