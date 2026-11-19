import { useState, useRef, useCallback, useEffect } from "react";
import styles from "./index.module.css";
import { useCollections } from "./collections";
import { CollectionSelector } from "./CollectionSelector";
import { getAllWords } from "./words";
import { generateSentences as geminiGenerateSentences, generateTts as geminiTts } from "./gemini";
import { audioKey, playBlob, stopCurrentAudio, cacheAudio } from "./audio";
import { insertSentence } from "./sentences";
import { useConfig } from "./config";
import { ApiKeyWarning } from "./ApiKeyWarning";
import { DEFAULT_DISPLAY_SCRIPT, getPreferredChineseText } from "./display";
import { StreamingPreview } from "./StreamingPreview";
import { AudioPlayIcon } from "./AudioPlayIcon";
import { extractPastedImages } from "./imageFiles";

const AUDIO_CONCURRENCY = 3;

async function getTtsFunction(provider) {
  if (provider === 'openai') {
    const { generateTts } = await import('./openai.js');
    return generateTts;
  }
  return geminiTts;
}

function SentenceForm({ onComplete }) {
  const [collections, collectionsError, collectionsLoading] = useCollections();
  const [selectedCollectionIds, setSelectedCollectionIds] = useState([]);
  const [count, setCount] = useState('');
  const [additionalInstructions, setAdditionalInstructions] = useState('');
  const [attachedImages, setAttachedImages] = useState([]);
  const nextImageIdRef = useRef(1);
  const [sentenceProvider, setSentenceProvider] = useState('gemini');
  const [status, setStatus] = useState('idle'); // idle | generating | error
  const [error, setError] = useState(null);
  const [streamText, setStreamText] = useState('');
  const abortRef = useRef(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const attachedImagesRef = useRef(attachedImages);
  attachedImagesRef.current = attachedImages;

  useEffect(() => {
    return () => {
      attachedImagesRef.current.forEach(image => URL.revokeObjectURL(image.previewUrl));
    };
  }, []);

  const handleInstructionsPaste = (e) => {
    const files = extractPastedImages(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    setAttachedImages(prev => [
      ...prev,
      ...files.map(file => ({
        id: nextImageIdRef.current++,
        file,
        previewUrl: URL.createObjectURL(file),
      })),
    ]);
  };

  const removeAttachedImage = (id) => {
    setAttachedImages(prev => {
      prev.filter(image => image.id === id).forEach(image => URL.revokeObjectURL(image.previewUrl));
      return prev.filter(image => image.id !== id);
    });
  };

  const handleToggleCollection = (id) => {
    setSelectedCollectionIds(prev =>
      prev.includes(id) ? prev.filter(c => c !== id) : [...prev, id]
    );
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStatus('idle');
  };

  const handleGenerate = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStatus('generating');
    setError(null);
    setStreamText('');

    try {
      const allWords = await getAllWords();
      const pinyinMap = {};
      for (const w of allWords) {
        if (w.simplified) pinyinMap[w.simplified] = w.pinyin;
        if (w.traditional) pinyinMap[w.traditional] = w.pinyin;
      }

      const filteredWords = selectedCollectionIds.length > 0
        ? allWords.filter(w =>
            w.collection_ids?.some(id => selectedCollectionIds.includes(id))
          )
        : allWords;

      const wordIdMap = {};
      for (const w of filteredWords) {
        if (w.simplified) wordIdMap[w.simplified] = w.id;
        if (w.traditional) wordIdMap[w.traditional] = w.id;
      }

      if (filteredWords.length === 0) {
        throw new Error('No words found in the selected collections.');
      }

      const objectives = selectedCollectionIds.length > 0 && collections
        ? collections
            .filter(c => selectedCollectionIds.includes(c.id) && c.objectives)
            .map(c => c.objectives)
            .join('\n')
        : '';

      const genFn = sentenceProvider === 'openai'
        ? (await import('./openai.js')).generateSentences
        : geminiGenerateSentences;

      const result = await genFn(filteredWords, {
        count: count ? Number(count) : undefined,
        objectives: objectives || undefined,
        additionalInstructions: additionalInstructions.trim() || undefined,
        images: attachedImages.map(image => image.file),
        signal: controller.signal,
        onChunk: (_chunk, fullText) => {
          if (!controller.signal.aborted) {
            setStreamText(fullText);
          }
        },
      });

      if (controller.signal.aborted) return;

      const sentences = (result.sentences || []).map((s, i) => ({
        ...s,
        id: `gen-${Date.now()}-${i}`,
        audioBlob: null,
        audioMetadata: null,
        audioStatus: 'idle',
        audioError: null,
      }));

      onComplete({ sentences, pinyinMap, wordIdMap, collectionIds: selectedCollectionIds });
    } catch (err) {
      if (err.name === 'AbortError' || controller.signal.aborted) {
        setStatus('idle');
        return;
      }
      setError(err);
      setStatus('error');
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  };

  if (status === 'generating') {
    return (
      <StreamingPreview
        active={true}
        streamText={streamText}
        meta={[count ? `Sentences: ${count}` : null, attachedImages.length ? `Images: ${attachedImages.length}` : null].filter(Boolean).join(' · ') || undefined}
        onCancel={handleCancel}
      />
    );
  }

  return (
    <div>
      {status === 'error' && (
        <div className={styles.errorBox} style={{ marginBottom: 12 }}>
          <p>{error?.message || String(error)}</p>
        </div>
      )}

      <div className={styles.form}>
        <div className={styles.formField}>
          <label>Collections</label>
          <CollectionSelector
            collections={collections}
            loading={collectionsLoading}
            error={collectionsError}
            selectedIds={selectedCollectionIds}
            onToggle={handleToggleCollection}
            emptyMessage="No collections yet. Create one in the Collections tab."
          />
          {selectedCollectionIds.length === 0 && collections?.length > 0 && (
            <p className={styles.formHint}>No collections selected — will use all words.</p>
          )}
        </div>

        <div className={styles.formField}>
          <label>Number of sentences</label>
          <input
            type="number"
            min={1}
            max={50}
            value={count}
            onChange={(e) => setCount(e.target.value)}
            placeholder="Optional"
          />
        </div>

        <div className={styles.formField}>
          <label>Additional instructions (optional)</label>
          <textarea
            rows={3}
            placeholder="e.g. Focus on food-related topics, use past tense... Paste images here to attach them as references."
            value={additionalInstructions}
            onChange={(e) => setAdditionalInstructions(e.target.value)}
            onPaste={handleInstructionsPaste}
          />
          {attachedImages.length > 0 && (
            <ul className={styles.attachedImageList}>
              {attachedImages.map(image => (
                <li key={image.id} className={styles.attachedImageItem}>
                  <img
                    className={styles.attachedImageThumb}
                    src={image.previewUrl}
                    alt={image.file.name || 'Attached image'}
                  />
                  <button
                    type="button"
                    className={styles.attachedImageRemove}
                    onClick={() => removeAttachedImage(image.id)}
                    title="Remove image"
                    aria-label="Remove image"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className={styles.formHint}>
            {attachedImages.length > 0
              ? `${attachedImages.length} image${attachedImages.length === 1 ? '' : 's'} attached as reference.`
              : 'Paste an image into the box above to attach it as a reference.'}
          </p>
        </div>

        <div className={styles.formField}>
          <label>Provider</label>
          <select value={sentenceProvider} onChange={e => setSentenceProvider(e.target.value)}>
            <option value="gemini">Gemini</option>
            <option value="openai">OpenAI</option>
          </select>
        </div>

        <div className={styles.formActions}>
          <div />
          <button className={styles.primaryButton} onClick={handleGenerate}>
            Generate Sentences
          </button>
        </div>
      </div>
    </div>
  );
}

function SentencePlayButton({ sentence, onAudioReady, ttsProvider }) {
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const mountedRef = useRef(true);
  const audioRef = useRef(null);
  const requestAbortRef = useRef(null);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      requestAbortRef.current?.abort();
      audioRef.current?.pause();
    };
  }, []);

  const trackAudio = useCallback((audio) => {
    audioRef.current = audio;
    setPlaying(true);

    const cleanup = () => {
      if (audioRef.current === audio) audioRef.current = null;
      if (mountedRef.current) setPlaying(false);
    };

    audio.addEventListener('ended', cleanup, { once: true });
    audio.addEventListener('error', cleanup, { once: true });
    audio.addEventListener('pause', cleanup, { once: true });
  }, []);

  const handlePlay = async (e) => {
    e.stopPropagation();

    if (sentence.audioBlob) {
      const audio = playBlob(sentence.audioBlob);
      trackAudio(audio);
      await audio.play();
      return;
    }

    setLoading(true);
    requestAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;

    try {
      const tts = await getTtsFunction(ttsProvider);
      const result = await tts(sentence.simplified, { signal: controller.signal, kind: 'sentence', pinyin: sentence.pinyin });
      if (mountedRef.current && !controller.signal.aborted) {
        onAudioReady(sentence.id, result);
        const audio = playBlob(result.blob);
        trackAudio(audio);
        await audio.play();
      }
    } catch (err) {
      if (err.name === 'AbortError' || controller.signal.aborted) {
        return;
      }
      console.error('Sentence audio failed:', err);
      if (mountedRef.current) {
        audioRef.current = null;
        setPlaying(false);
      }
    } finally {
      if (requestAbortRef.current === controller) {
        requestAbortRef.current = null;
      }
      if (mountedRef.current) setLoading(false);
    }
  };

  return (
    <button
      className={`${styles.smallButton} ${styles.playButton} ${sentence.audioBlob ? styles.playButtonCached : ''}`}
      onClick={handlePlay}
      disabled={loading || playing}
      title={sentence.audioBlob ? 'Play audio' : 'Generate & play audio'}
    >
      <AudioPlayIcon loading={loading} playing={playing} />
    </button>
  );
}

function SentenceCard({ sentence, index, displayScript, pinyinMap, wordIdMap, collectionIds, ttsProvider, onAudioReady, showMode, revealed, onReveal }) {
  const chineseText = getPreferredChineseText(sentence, displayScript);
  const showChinese = showMode === 'both' || showMode === 'zh' || revealed;
  const showEnglish = showMode === 'both' || showMode === 'en' || revealed;
  const [saveState, setSaveState] = useState('idle'); // idle | saving | saved | error

  const handleSave = async () => {
    setSaveState('saving');
    try {
      const wordIds = (sentence.words_used || [])
        .map(text => wordIdMap?.[text])
        .filter(id => id != null);

      if (sentence.audioBlob && sentence.pinyin) {
        await cacheAudio(audioKey(sentence.pinyin), sentence.audioBlob, {
          mimeType: sentence.audioMetadata?.mimeType || sentence.audioBlob.type || 'audio/wav',
          durationMs: sentence.audioMetadata?.durationMs || null,
          model: sentence.audioMetadata?.model || 'generated',
          voice: sentence.audioMetadata?.voice || null,
        });
      }

      await insertSentence({
        simplified: sentence.simplified,
        traditional: sentence.traditional,
        pinyin: sentence.pinyin,
        english: sentence.english,
        collection_ids: collectionIds || [],
        word_ids: wordIds,
      });

      setSaveState('saved');
    } catch (err) {
      console.error('Failed to save sentence:', err);
      setSaveState('error');
    }
  };

  const saveLabel = {
    idle: 'Save',
    saving: 'Saving…',
    saved: 'Saved ✓',
    error: 'Retry Save',
  }[saveState];

  return (
    <div className={styles.sentenceCard}>
      <div className={styles.sentenceMain}>
        <div className={styles.sentenceIndex}>{index + 1}</div>
        <div className={styles.sentenceContent}>
          {showChinese ? (
            <>
              <div className={styles.sentenceChinese}>
                <SentencePlayButton
                  sentence={sentence}
                  ttsProvider={ttsProvider}
                  onAudioReady={onAudioReady}
                />
                <span>{chineseText}</span>
              </div>
              <div className={styles.sentencePinyin}>{sentence.pinyin}</div>
            </>
          ) : (
            <button
              type="button"
              className={styles.sentenceRevealButton}
              onClick={() => onReveal(sentence.id)}
            >
              Click to reveal Chinese
            </button>
          )}
          {showEnglish ? (
            <div className={styles.sentenceEnglish}>{sentence.english}</div>
          ) : (
            <button
              type="button"
              className={styles.sentenceRevealButton}
              onClick={() => onReveal(sentence.id)}
            >
              Click to reveal English
            </button>
          )}
          {showChinese && sentence.words_used && sentence.words_used.length > 0 && (
            <div className={styles.sentenceWordsUsed}>
              {sentence.words_used.map((word, i) => (
                <span key={i} className={styles.tag} title={pinyinMap?.[word]}>{word}</span>
              ))}
            </div>
          )}
        </div>
        <div className={styles.sentenceCardActions}>
          <button
            type="button"
            className={styles.smallButton}
            onClick={handleSave}
            disabled={saveState === 'saving' || saveState === 'saved'}
            title={saveState === 'saved' ? 'Sentence saved' : 'Save this sentence'}
          >
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function SentenceResults({ initialSentences, pinyinMap, wordIdMap, collectionIds, onReset }) {
  const [displayScript] = useConfig('display_script');
  const [sentences, setSentences] = useState(initialSentences);
  const [ttsProvider, setTtsProvider] = useState('gemini');
  const [audioProgress, setAudioProgress] = useState(null);
  const [showMode, setShowMode] = useState('both'); // 'both' | 'zh' | 'en'
  const [revealedIds, setRevealedIds] = useState(() => new Set());
  const abortRef = useRef(null);
  const preferredScript = displayScript || DEFAULT_DISPLAY_SCRIPT;

  const handleShowModeChange = (mode) => {
    setShowMode(mode);
    setRevealedIds(new Set());
  };

  const handleReveal = (id) => {
    setRevealedIds(prev => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      stopCurrentAudio();
    };
  }, []);

  const handleAudioReady = (sentenceId, audioResult) => {
    setSentences(prev => prev.map(s =>
      s.id === sentenceId
        ? { ...s, audioBlob: audioResult.blob, audioMetadata: audioResult, audioStatus: 'ready' }
        : s
    ));
  };

  const handleCancelAudio = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setAudioProgress(null);
  };

  const handleGenerateAllAudio = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const toGenerate = sentences.filter(s => !s.audioBlob);
    const total = toGenerate.length;
    let completed = 0;

    setAudioProgress({ completed: 0, total });

    const tts = await getTtsFunction(ttsProvider);
    const queue = [...toGenerate];
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < queue.length) {
        if (controller.signal.aborted) return;

        const current = nextIndex++;
        const sentence = queue[current];

        try {
          const result = await tts(sentence.simplified, { signal: controller.signal, kind: 'sentence', pinyin: sentence.pinyin });
          if (controller.signal.aborted) return;

          setSentences(prev => prev.map(s =>
            s.id === sentence.id
              ? { ...s, audioBlob: result.blob, audioMetadata: result, audioStatus: 'ready' }
              : s
          ));
        } catch (err) {
          if (err.name === 'AbortError' || controller.signal.aborted) return;
          console.error(`Audio failed for sentence ${sentence.id}:`, err);
          setSentences(prev => prev.map(s =>
            s.id === sentence.id ? { ...s, audioStatus: 'error', audioError: err.message } : s
          ));
        }

        completed++;
        if (controller.signal.aborted) return;
        setAudioProgress({ completed, total });
      }
    };

    try {
      const workerCount = Math.min(AUDIO_CONCURRENCY, total);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (!controller.signal.aborted) {
        setAudioProgress(null);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  };

  const audioCount = sentences.filter(s => s.audioBlob).length;
  const uniqueWordsUsed = [...new Set(sentences.flatMap(s => s.words_used || []))];

  return (
    <div>
      <div className={styles.sentenceToolbar}>
        <p className={styles.formHint}>
          Generated {sentences.length} sentences using {uniqueWordsUsed.length} vocabulary words
        </p>
        <div className={styles.sentenceToolbarActions}>
          <div className={styles.sentenceShowModeGroup} role="group" aria-label="Show mode">
            <button
              type="button"
              className={`${styles.sentenceShowModeButton} ${showMode === 'both' ? styles.sentenceShowModeButtonActive : ''}`}
              onClick={() => handleShowModeChange('both')}
            >
              Both
            </button>
            <button
              type="button"
              className={`${styles.sentenceShowModeButton} ${showMode === 'zh' ? styles.sentenceShowModeButtonActive : ''}`}
              onClick={() => handleShowModeChange('zh')}
            >
              Chinese only
            </button>
            <button
              type="button"
              className={`${styles.sentenceShowModeButton} ${showMode === 'en' ? styles.sentenceShowModeButtonActive : ''}`}
              onClick={() => handleShowModeChange('en')}
            >
              English only
            </button>
          </div>
          <select value={ttsProvider} onChange={e => setTtsProvider(e.target.value)}>
            <option value="gemini">Gemini TTS</option>
            <option value="openai">OpenAI TTS</option>
          </select>
          {audioCount < sentences.length && !abortRef.current && (
            <button className={styles.primaryButton} onClick={handleGenerateAllAudio}>
              Generate All Audio ({sentences.length - audioCount} remaining)
            </button>
          )}
          {abortRef.current && (
            <button className={styles.secondaryButton} onClick={handleCancelAudio}>
              Cancel Audio
            </button>
          )}
          <button className={styles.secondaryButton} onClick={onReset}>
            New Generation
          </button>
        </div>
      </div>

      {audioProgress && audioProgress.total > 0 && (
        <div className={styles.progressBar}>
          <div
            className={styles.progressFill}
            style={{ width: `${(audioProgress.completed / audioProgress.total) * 100}%` }}
          />
        </div>
      )}

      <div className={styles.sentenceList}>
        {sentences.map((sentence, index) => (
          <SentenceCard
            key={sentence.id}
            sentence={sentence}
            index={index}
            displayScript={preferredScript}
            pinyinMap={pinyinMap}
            wordIdMap={wordIdMap}
            collectionIds={collectionIds}
            ttsProvider={ttsProvider}
            onAudioReady={handleAudioReady}
            showMode={showMode}
            revealed={revealedIds.has(sentence.id)}
            onReveal={handleReveal}
          />
        ))}
      </div>
    </div>
  );
}

export function GenerateSentences() {
  const [result, setResult] = useState(null);

  return (
    <div>
      <div className={styles.sectionHeader}>
        <h2>Generate Sentences</h2>
      </div>

      <ApiKeyWarning />

      {result ? (
        <SentenceResults
          key={result.key}
          initialSentences={result.sentences}
          pinyinMap={result.pinyinMap}
          wordIdMap={result.wordIdMap}
          collectionIds={result.collectionIds}
          onReset={() => setResult(null)}
        />
      ) : (
        <SentenceForm
          onComplete={({ sentences, pinyinMap, wordIdMap, collectionIds }) =>
            setResult({ sentences, pinyinMap, wordIdMap, collectionIds, key: Date.now() })
          }
        />
      )}
    </div>
  );
}
