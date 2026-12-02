import OpenAI from "openai";
import { toFile } from "openai/uploads";
import { withAiLog } from "./aiCallLogger.js";

// Speech -> text runs on Groq first (same Whisper family, same 99 languages,
// free tier on our usage) and falls back to OpenAI whisper-1 - exactly the
// old behaviour - whenever Groq is not configured, is rate limited, is down,
// times out or returns any error. Users never see a Groq failure; the worst
// case is the old cost for that one request.
//
// Env:
//   GROQ_API_KEY      Groq key. Not set => Groq is skipped, whisper-1 only.
//   GROQ_STT_MODEL    optional, default "whisper-large-v3-turbo"
//                     ("whisper-large-v3" = a bit more accurate, slower,
//                     same free limits, ~3x the paid price)
//   GROQ_STT_DISABLED optional, "true" = kill switch, whisper-1 only.

// Initialize lazily or ensure process.env.OPENAI_API_KEY is present
const getOpenAIClient = () => {
  return new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
  });
};

const GROQ_TIMEOUT_MS = 45 * 1000; // Groq does a 15-min note in seconds; anything slower => fall back
const GROQ_DEFAULT_COOLDOWN_MS = 60 * 1000;
const GROQ_MAX_COOLDOWN_MS = 60 * 60 * 1000;

// After a 429 (free-tier limit hit) we skip Groq until it says we can retry,
// so users don't wait for a doomed Groq call before the fallback. In-memory
// per server process; it resets on restart, which is harmless.
let groqSkipUntil = 0;

const groqEnabled = () =>
  Boolean(process.env.GROQ_API_KEY?.trim()) &&
  String(process.env.GROQ_STT_DISABLED || "").toLowerCase() !== "true";

const getGroqClient = () =>
  new OpenAI({
    apiKey: process.env.GROQ_API_KEY.trim(),
    baseURL: "https://api.groq.com/openai/v1",
    timeout: GROQ_TIMEOUT_MS,
    maxRetries: 0, // never retry Groq here - the fallback is the retry
  });

// How long to skip Groq after a 429. Groq sends retry-after (seconds).
function groqCooldownMs(error) {
  const header = error?.headers?.get?.("retry-after") ?? error?.headers?.["retry-after"];
  const seconds = Number.parseFloat(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, GROQ_MAX_COOLDOWN_MS);
  }
  return GROQ_DEFAULT_COOLDOWN_MS;
}

// Whisper's hard upload limit.
export const WHISPER_MAX_BYTES = 25 * 1024 * 1024;

// Whisper picks the decoder from the file NAME, so the name must match the
// real content. It used to be "audio.m4a" for everything, including WhatsApp
// Opus/Ogg notes and MP3s. Read the format from the first bytes instead.
export function detectAudioExtension(buffer) {
  if (!buffer || buffer.length < 12) return null;
  const ascii = (start, end) => buffer.toString("latin1", start, end);
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "wav";
  if (ascii(0, 3) === "ID3") return "mp3";
  if (ascii(4, 8) === "ftyp") return "m4a"; // mp4 family (m4a/mp4/3gp)
  if (ascii(0, 4) === "fLaC") return "flac";
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return "webm";
  if (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) return "m4a"; // raw AAC (ADTS)
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return "mp3";
  return null;
}

const NAME_EXTENSIONS = new Set(["flac", "m4a", "mp3", "mp4", "mpeg", "mpga", "oga", "ogg", "wav", "webm"]);

// Returns the transcript text, or null if Groq should be skipped/failed and
// the caller must fall back. Never throws.
async function transcribeWithGroq(audioBuffer, fileName) {
  if (!groqEnabled()) return null;
  if (Date.now() < groqSkipUntil) return null;

  try {
    const groq = getGroqClient();
    // Fresh File object per provider: a consumed upload body can't be re-sent.
    const file = await toFile(audioBuffer, fileName);
    const transcription = await withAiLog("groq", "transcribe", () =>
      groq.audio.transcriptions.create({
        file,
        model: process.env.GROQ_STT_MODEL?.trim() || "whisper-large-v3-turbo",
      })
    );
    const text = transcription?.text;
    if (typeof text !== "string") {
      console.error("Groq STT returned no text field, falling back to whisper-1.");
      return null;
    }
    // Groq returns a leading space (" Hello..."); whisper-1 doesn't. Trim so
    // the app shows the same text as before.
    return text.trim();
  } catch (error) {
    const status = error?.status ?? null;
    if (status === 429) {
      const ms = groqCooldownMs(error);
      groqSkipUntil = Date.now() + ms;
      console.warn(`Groq STT rate limited (429), using whisper-1 for the next ${Math.round(ms / 1000)}s.`);
    } else {
      console.error(`Groq STT failed (status ${status ?? "n/a"}), falling back to whisper-1:`, error?.message);
    }
    return null;
  }
}

export const transcribeAudio = async (audioBuffer, originalName = null) => {
  const fromName = String(originalName || "").split(".").pop()?.toLowerCase();
  const ext =
    detectAudioExtension(audioBuffer) ||
    (fromName === "opus" ? "ogg" : NAME_EXTENSIONS.has(fromName) ? fromName : null) ||
    "m4a";
  const fileName = `audio.${ext}`;

  // 1. Groq (free tier). null => use the old path below.
  const groqText = await transcribeWithGroq(audioBuffer, fileName);
  if (groqText !== null) return groqText;

  // 2. Fallback: OpenAI whisper-1, unchanged from before.
  try {
    const openai = getOpenAIClient();
    const file = await toFile(audioBuffer, fileName);

    const transcription = await withAiLog("whisper", "transcribe", () =>
      openai.audio.transcriptions.create({
        file,
        model: "whisper-1",
      })
    );

    return transcription.text;
  } catch (error) {
    console.error("Whisper Error:", error);
    throw new Error("Failed to transcribe audio.");
  }
};
