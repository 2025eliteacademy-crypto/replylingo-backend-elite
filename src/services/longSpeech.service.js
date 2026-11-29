// Voice for a translation of any length (the on-demand "Listen" button).
//
// Google TTS takes at most 5000 BYTES of text per request (a Hindi or Arabic
// character is 2-3 bytes), so long translations are split at sentence ends
// into pieces under CHUNK_BYTES, voiced in parallel, and the MP3s joined
// (MP3 frames can simply be concatenated). Encoded at 48 kbps mono: clear for
// speech and about 1/3 the size, so long answers still fit in one response.

import { generateTranslatedSpeech } from "./tts.service.js";

const CHUNK_BYTES = 4500;
const MAX_CHUNKS = 12; // ~54KB of text: far more than a 15-minute note's translation
const PARALLEL = 4;
export const SPEECH_KBPS = 48;

const byteLength = (s) => Buffer.byteLength(s, "utf8");

// Split a piece that is still too big (no sentence breaks) at spaces, then
// by characters as a last resort.
function splitHard(text) {
  const out = [];
  let current = "";
  for (const word of text.split(/(\s+)/)) {
    if (byteLength(current + word) <= CHUNK_BYTES) {
      current += word;
      continue;
    }
    if (current.trim()) out.push(current.trim());
    current = "";
    if (byteLength(word) <= CHUNK_BYTES) {
      current = word;
    } else {
      let piece = "";
      for (const ch of word) {
        if (byteLength(piece + ch) > CHUNK_BYTES) {
          out.push(piece);
          piece = "";
        }
        piece += ch;
      }
      current = piece;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

export function splitForSpeech(text) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (byteLength(clean) <= CHUNK_BYTES) return [clean];

  // Sentence ends in Latin, Devanagari (।), CJK (。！？), Arabic (؟), plus newlines.
  const sentences = clean.match(/[^.!?。！？।؟\n]+[.!?。！？।؟]*[\s\n]*/g) || [clean];
  const chunks = [];
  let current = "";
  for (const sentence of sentences) {
    if (byteLength(current + sentence) <= CHUNK_BYTES) {
      current += sentence;
      continue;
    }
    if (current.trim()) chunks.push(current.trim());
    if (byteLength(sentence) <= CHUNK_BYTES) {
      current = sentence;
    } else {
      chunks.push(...splitHard(sentence));
      current = "";
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/**
 * -> MP3 Buffer, or null when this language has no voice / a piece failed.
 * Throws { errorCode: "VOICE_TOO_LONG" } for text beyond MAX_CHUNKS.
 */
export async function generateLongSpeech(text, targetLanguageCode, targetLanguageName, voiceId) {
  const chunks = splitForSpeech(text);
  if (chunks.length === 0) return null;
  if (chunks.length > MAX_CHUNKS) {
    const err = new Error("Text is too long to voice.");
    err.errorCode = "VOICE_TOO_LONG";
    throw err;
  }

  const buffers = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i += PARALLEL) {
    const batch = chunks.slice(i, i + PARALLEL);
    const results = await Promise.all(
      batch.map((chunk) =>
        generateTranslatedSpeech(chunk, targetLanguageCode, targetLanguageName, voiceId, { kbps: SPEECH_KBPS })
      )
    );
    results.forEach((buf, j) => {
      buffers[i + j] = buf;
    });
    // A missing piece would play as a gap mid-sentence: give no audio instead.
    if (results.some((buf) => !buf)) return null;
  }
  return Buffer.concat(buffers);
}
