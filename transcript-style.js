// ---- Transcript stylizing ----
// Turns Whisper's flat transcript into something with a bit of personality, using
// signal the plain text alone doesn't carry: how long the gaps between words were
// (a real pause -> "..."), how loud a word was relative to the rest of the clip
// (spoken with real emphasis -> CAPS), whether a word was actually heard clearly at
// all (mumbled/rushed -> garbled gibberish), and whether it was sung rather than
// spoken (pitch genuinely moved while it was held -> stretched vowels). All of it
// reads straight off word-level timestamps against the same 16kHz PCM already
// decoded for Whisper — no extra audio pass, no model changes. Every knob below is
// a named constant so this can be tuned by feel (change a number, reload, record a
// test clip) without touching the recording or transcription pipeline itself.

const SAMPLE_RATE = 16000;

// Gaps shorter than this are just normal breathing room between words, not a pause
// worth calling out.
const PAUSE_MIN_SECONDS = 0.6;
// Every additional this-many seconds of silence earns one more "." on top of the
// starting 3, up to PAUSE_MAX_DOTS.
const PAUSE_SECONDS_PER_DOT = 0.35;
const PAUSE_MAX_DOTS = 12;

// A word's RMS has to beat the median word RMS for the clip (see baselineRms
// below) by at least this multiple to read as genuinely emphasized rather than
// just normal variation in speech.
const EMPHASIS_RMS_RATIO = 1.6;
// ...but ignore anything below this in absolute terms — a "loud" word in an
// otherwise near-silent clip is noise, not emphasis.
const EMPHASIS_MIN_RMS = 0.015;

// Rough average English speaking rate, used as the baseline both "garbled" (way
// faster than this) and "sung" (way slower than this) measure themselves against.
const BASELINE_CHARS_PER_SECOND = 13;

// ---- Garbled / low-confidence words -> stylized gibberish ----
// Transformers.js's automatic-speech-recognition pipeline never surfaces Whisper's
// real per-token confidence — model.generate() supports output_scores, but
// _call_whisper() only ever reads .sequences/.token_timestamps off the result, so
// any scores requested are silently dropped before they'd reach here. On-device
// stays the primary path regardless: these two rough proxies (a word much quieter
// than the clip's own typical word — same RMS machinery as emphasis, just the
// other end of the scale — or one crammed into far less time than its letters
// should plausibly take) decide which words are even worth a second look. Only
// THOSE get sent off-device (see fetchRealConfidence below) for a real answer —
// on-device first, off-device only for the word that actually needs it.
const GARBLE_QUIET_RATIO = 0.22; // word RMS / clip RMS at or below this -> mumbled
const GARBLE_MIN_RMS = 0.004; // below this it's silence, not mumbling (already caught upstream of this module) — kept below GARBLE_QUIET_RATIO's own cutoff for a typical clip, or nothing could ever qualify as "quiet" without also being floored out first
const GARBLE_FAST_CHARS_PER_SECOND = BASELINE_CHARS_PER_SECOND * 3.2; // implausibly rushed for its letter count

// A candidate word only actually gets garbled if Deepgram's own confidence for
// that same snippet comes back below this. Deepgram's confidence runs 0-1;
// clearly-spoken words routinely score well above 0.85, so this is a genuinely
// low bar — the on-device proxy above is what's doing the hard work of picking
// candidates at all; this just confirms with a real number before committing to
// visibly-corrupted gibberish on the page.
const CLOUD_CONFIDENCE_THRESHOLD = 0.5;
const WORD_CONFIDENCE_ENDPOINT = "/api/word-confidence";

// ---- Singing / elongated delivery -> stretched vowels ----
// Text and volume alone can't tell "sung" from "just talking slowly" — that needs
// actual pitch. A word only gets stretched if BOTH hold: it took much longer than
// its letter count should (how much drives how many extra letters get added), AND
// its pitch genuinely moved while it was held (gates out flat, monotone delivery
// that's merely slow).
const ELONGATION_MIN_FACTOR = 2.5; // word's actual duration vs. its expected spoken duration
const ELONGATION_FACTOR_PER_EXTRA_REPEAT = 0.4;
const ELONGATION_MIN_EXTRA_REPEATS = 2;
const ELONGATION_MAX_EXTRA_REPEATS = 20;

// Simple autocorrelation pitch tracker over short frames within the word — nowhere
// near as robust as YIN/CREPE, but plenty to tell "the pitch moved" from "flat
// monotone speech," which is all this needs to decide.
const PITCH_FRAME_MS = 30;
const PITCH_HOP_MS = 15;
const PITCH_MIN_HZ = 70;
const PITCH_MAX_HZ = 400;
const PITCH_VOICING_THRESHOLD = 0.4; // min normalized autocorrelation to trust a frame's pitch at all
const PITCH_MIN_VOICED_FRAMES = 3; // too little voiced signal in the word to trust a pitch reading
const PITCH_MIN_RANGE_SEMITONES = 4.0; // real melodic movement, not natural micro-variation in speech

function rmsOf(pcm, startSample, endSample) {
  const from = Math.max(0, startSample);
  const to = Math.min(pcm.length, endSample);
  if (to <= from) return 0;
  let sumSquares = 0;
  for (let i = from; i < to; i++) sumSquares += pcm[i] * pcm[i];
  return Math.sqrt(sumSquares / (to - from));
}

function pauseDots(gapSeconds) {
  if (gapSeconds < PAUSE_MIN_SECONDS) return "";
  const extraDots = Math.round((gapSeconds - PAUSE_MIN_SECONDS) / PAUSE_SECONDS_PER_DOT);
  return ".".repeat(Math.min(PAUSE_MAX_DOTS, 3 + Math.max(0, extraDots)));
}

// Splits off trailing punctuation ("now," -> "now" + ",") so garbling/elongating
// only ever touches actual letters, and the punctuation comes along for the ride
// unchanged on the end of whatever comes out.
function splitTrailingPunctuation(word) {
  const match = word.match(/^([A-Za-z']+)(.*)$/s);
  if (!match) return { core: "", suffix: word };
  return { core: match[1], suffix: match[2] };
}

function isVowel(ch) {
  return "aeiouAEIOU".includes(ch);
}

// Repeats the word's first vowel — matches "now" -> "noooooow" and "dreams" (first
// vowel "e") -> "dreeeeeeeeeeams" exactly, rather than guessing at a whole
// diphthong or stretching every vowel in the word.
function elongateWord(word, extraRepeats) {
  const { core, suffix } = splitTrailingPunctuation(word);
  const idx = [...core].findIndex(isVowel);
  if (idx === -1) return word;
  return core.slice(0, idx) + core[idx].repeat(1 + extraRepeats) + core.slice(idx + 1) + suffix;
}

// Keeps the real first letter (so it still reads as a "best guess" at the same
// word, per the brief) and scrambles a random-case tail after it — matches
// "now" -> "nOiwjNBHdkah". Genuinely randomized: this only ever runs once per note
// at creation time, same as the vibe check title's per-word tilt in app.js, so
// there's no expectation of it being stable/reproducible on a second look.
function garbleWord(word) {
  const { core, suffix } = splitTrailingPunctuation(word);
  if (!core) return word;
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const first = core[0].toLowerCase();
  const tailLength = core.length - 1 + Math.floor(Math.random() * 3);
  let tail = "";
  for (let i = 0; i < tailLength; i++) {
    const ch = letters[Math.floor(Math.random() * letters.length)];
    tail += Math.random() < 0.5 ? ch.toUpperCase() : ch;
  }
  return first + tail + suffix;
}

// Minimal 16-bit PCM WAV encoder — just enough to hand a short word-length
// snippet of the same Float32 PCM already in memory to an ASR API as a file,
// without pulling in an encoding library for what's a well-documented, fairly
// small binary format.
function encodeWav(float32Pcm, sampleRate) {
  const numSamples = float32Pcm.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  function writeString(offset, str) {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  }

  writeString(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate (16-bit mono)
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, float32Pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

// The off-device step — sends just this one word's audio to the serverless
// function (see api/word-confidence.js), which calls Deepgram server-side with
// a secret key that never reaches the client. Returns null (rather than
// throwing) on any failure — offline, a slow network, a misconfigured or
// missing API key, a rate limit — so a garble candidate always still has the
// on-device proxy's own answer to fall back on; off-device only ever refines
// the decision when it's actually reachable, it's never a hard dependency for
// the feature to work at all.
async function fetchRealConfidence(pcmSegment, sampleRate) {
  try {
    const wavBlob = encodeWav(pcmSegment, sampleRate);
    const res = await fetch(WORD_CONFIDENCE_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wavBlob,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return typeof data.confidence === "number" ? data.confidence : null;
  } catch {
    return null;
  }
}

// Normalized autocorrelation pitch estimate for a single frame, or null if the
// frame isn't voiced/tonal enough to trust.
function estimatePitchHz(frame, sampleRate) {
  const minLag = Math.floor(sampleRate / PITCH_MAX_HZ);
  const maxLag = Math.min(Math.floor(sampleRate / PITCH_MIN_HZ), frame.length - 1);
  if (maxLag <= minLag) return null;

  let bestLag = -1;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let cross = 0;
    let energyA = 0;
    let energyB = 0;
    for (let i = 0; i + lag < frame.length; i++) {
      cross += frame[i] * frame[i + lag];
      energyA += frame[i] * frame[i];
      energyB += frame[i + lag] * frame[i + lag];
    }
    const denom = Math.sqrt(energyA * energyB);
    if (denom <= 0) continue;
    const score = cross / denom;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  if (bestLag === -1 || bestScore < PITCH_VOICING_THRESHOLD) return null;
  return sampleRate / bestLag;
}

// Pitch RANGE (not average) across the word's duration, in semitones so "moved a
// real musical amount" reads the same regardless of the speaker's base register.
function pitchRangeSemitones(pcm, startSample, endSample, sampleRate) {
  const frameLen = Math.round((PITCH_FRAME_MS / 1000) * sampleRate);
  const hopLen = Math.round((PITCH_HOP_MS / 1000) * sampleRate);
  let minSemitone = Infinity;
  let maxSemitone = -Infinity;
  let voicedFrames = 0;

  for (let pos = startSample; pos + frameLen <= endSample; pos += hopLen) {
    const hz = estimatePitchHz(pcm.subarray(pos, pos + frameLen), sampleRate);
    if (hz == null) continue;
    voicedFrames++;
    const semitone = 12 * Math.log2(hz / 440);
    if (semitone < minSemitone) minSemitone = semitone;
    if (semitone > maxSemitone) maxSemitone = semitone;
  }

  if (voicedFrames < PITCH_MIN_VOICED_FRAMES) return { range: 0, voicedFrames };
  return { range: maxSemitone - minSemitone, voicedFrames };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// chunks: Whisper's word-level `result.chunks` (each `{ text, timestamp: [start, end] }`,
// seconds from clip start). pcm: the same Float32Array (16kHz mono) fed to the
// transcriber for this clip. Returns "" if there's nothing usable to work with —
// callers should fall back to the plain `result.text` in that case. Async because
// a garble candidate (see GARBLE_QUIET_RATIO/GARBLE_FAST_CHARS_PER_SECOND above)
// makes one off-device call to confirm with Deepgram's real confidence before
// actually garbling it — every other word here is decided entirely on-device, as
// before.
export async function stylizeTranscript(chunks, pcm) {
  const words = (chunks || []).filter((c) => c.text && c.text.trim());
  if (!words.length) return "";

  // Baseline is the MEDIAN of each word's own RMS, not one RMS over the whole
  // clip, whenever there are enough words for that to mean anything. A
  // whole-clip figure is dragged around by exactly the things it shouldn't be:
  // a single shouted word pulls it up enough that every ordinary word starts
  // reading as "quiet by comparison" (false-positive mumble-garble), and the
  // silence *between* words pulls it down enough that normal speech starts
  // reading as "loud by comparison" (false-positive emphasis). Each word
  // getting one equal vote, regardless of its own volume or duration or the
  // gaps around it, is what "was this word louder/quieter than a TYPICAL word
  // here" actually means — but with only one or two words in the whole clip,
  // "the median" is just one of those words, which makes the comparison
  // circular (a single word is always exactly "1x itself"). Below that, the
  // old whole-clip figure is still the more sensible fallback: with so little
  // else in the clip to skew it, it isn't the problem it is for a longer one.
  const MIN_WORDS_FOR_MEDIAN_BASELINE = 3;
  const wordRmsValues = words
    .map((c) => (c.timestamp ? rmsOf(pcm, Math.round(c.timestamp[0] * SAMPLE_RATE), Math.round(c.timestamp[1] * SAMPLE_RATE)) : null))
    .filter((v) => v != null);
  const baselineRms =
    wordRmsValues.length >= MIN_WORDS_FOR_MEDIAN_BASELINE ? median(wordRmsValues) : rmsOf(pcm, 0, pcm.length);

  const tokens = [];
  let prevEnd = null;

  for (const chunk of words) {
    const [start, end] = chunk.timestamp || [null, null];

    if (prevEnd != null && start != null) {
      const dots = pauseDots(start - prevEnd);
      if (dots) tokens.push(dots);
    }

    let word = chunk.text.trim();
    const hasTiming = start != null && end != null && baselineRms > 0;
    const duration = hasTiming ? end - start : null;
    const wordRms = hasTiming ? rmsOf(pcm, Math.round(start * SAMPLE_RATE), Math.round(end * SAMPLE_RATE)) : null;
    const { core } = splitTrailingPunctuation(word);
    const charsPerSecond = duration && core.length ? core.length / duration : null;

    const isGarbleCandidate =
      wordRms != null &&
      wordRms >= GARBLE_MIN_RMS &&
      (wordRms / baselineRms <= GARBLE_QUIET_RATIO ||
        (charsPerSecond != null && charsPerSecond >= GARBLE_FAST_CHARS_PER_SECOND));

    let isGarbled = isGarbleCandidate;
    if (isGarbleCandidate && start != null && end != null) {
      const segment = pcm.subarray(Math.round(start * SAMPLE_RATE), Math.round(end * SAMPLE_RATE));
      const realConfidence = await fetchRealConfidence(segment, SAMPLE_RATE);
      // Got a real answer -> trust it over the on-device guess. Didn't (offline,
      // network hiccup, no API key configured yet) -> the on-device proxy's own
      // guess is still there, unchanged.
      if (realConfidence != null) {
        isGarbled = realConfidence < CLOUD_CONFIDENCE_THRESHOLD;
      }
    }

    if (isGarbled) {
      word = garbleWord(word);
    } else {
      if (charsPerSecond != null) {
        const elongationFactor = BASELINE_CHARS_PER_SECOND / charsPerSecond;
        if (elongationFactor >= ELONGATION_MIN_FACTOR) {
          const { range, voicedFrames } = pitchRangeSemitones(
            pcm,
            Math.round(start * SAMPLE_RATE),
            Math.round(end * SAMPLE_RATE),
            SAMPLE_RATE
          );
          if (voicedFrames >= PITCH_MIN_VOICED_FRAMES && range >= PITCH_MIN_RANGE_SEMITONES) {
            const extraRepeats = Math.min(
              ELONGATION_MAX_EXTRA_REPEATS,
              ELONGATION_MIN_EXTRA_REPEATS +
                Math.round((elongationFactor - ELONGATION_MIN_FACTOR) / ELONGATION_FACTOR_PER_EXTRA_REPEAT)
            );
            word = elongateWord(word, extraRepeats);
          }
        }
      }

      if (wordRms != null && wordRms >= EMPHASIS_MIN_RMS && wordRms / baselineRms >= EMPHASIS_RMS_RATIO) {
        word = word.toUpperCase();
      }
    }

    tokens.push(word);
    if (end != null) prevEnd = end;
  }

  return tokens.join(" ");
}
