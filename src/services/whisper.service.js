import OpenAI from "openai";
import { toFile } from "openai/uploads";
import { withAiLog } from "./aiCallLogger.js";

// Initialize lazily or ensure process.env.OPENAI_API_KEY is present
const getOpenAIClient = () => {
  return new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
  });
};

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

export const transcribeAudio = async (audioBuffer, originalName = null) => {
  try {
    const openai = getOpenAIClient();
    const fromName = String(originalName || "").split(".").pop()?.toLowerCase();
    const ext =
      detectAudioExtension(audioBuffer) ||
      (fromName === "opus" ? "ogg" : NAME_EXTENSIONS.has(fromName) ? fromName : null) ||
      "m4a";
    const file = await toFile(audioBuffer, `audio.${ext}`);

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
