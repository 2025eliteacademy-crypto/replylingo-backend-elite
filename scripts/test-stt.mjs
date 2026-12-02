// Local test for speech-to-text (Groq first, whisper-1 fallback).
// Does NOT touch the database, users or credits. Costs: Groq free tier for
// test 2, and one short whisper-1 call (fractions of a cent) for test 3.
//
// Usage (from the backend folder):
//   node scripts/test-stt.mjs "C:\path\to\voice-note.ogg"
//
// Any voice note works: WhatsApp .opus/.ogg, .m4a, .mp3, .wav.

import "dotenv/config";
import fs from "fs";
import path from "path";

const audioPath = process.argv[2];
if (!audioPath || !fs.existsSync(audioPath)) {
  console.error('Give a voice note file: node scripts/test-stt.mjs "C:\\path\\to\\note.ogg"');
  process.exit(1);
}

// Record which API hosts are actually called, so we can see Groq vs OpenAI.
const realFetch = globalThis.fetch;
let hosts = [];
globalThis.fetch = (input, init) => {
  try {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.protocol.startsWith("http")) hosts.push(url.hostname);
  } catch {}
  return realFetch(input, init);
};

const { transcribeAudio } = await import("../src/services/whisper.service.js");
const buffer = fs.readFileSync(audioPath);
const name = path.basename(audioPath);
let failures = 0;

const line = () => console.log("-".repeat(60));

// 1. Is the Groq key valid?
line();
console.log("1) Groq key check");
if (!process.env.GROQ_API_KEY?.trim()) {
  console.log("   FAIL: GROQ_API_KEY is not in .env");
  failures++;
} else {
  const res = await realFetch("https://api.groq.com/openai/v1/models", {
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY.trim()}` },
  });
  const ok = res.ok;
  console.log(ok ? "   OK: key accepted by Groq" : `   FAIL: Groq answered HTTP ${res.status}`);
  if (!ok) failures++;
}

async function run(label, expectHost) {
  line();
  console.log(label);
  hosts = [];
  const t = Date.now();
  try {
    const text = await transcribeAudio(buffer, name);
    const used = hosts.includes("api.groq.com") && !hosts.includes("api.openai.com")
      ? "Groq"
      : hosts.includes("api.openai.com") ? "OpenAI whisper-1" : "unknown";
    const pass = used === expectHost;
    if (!pass) failures++;
    console.log(`   ${pass ? "OK" : "FAIL"}: handled by ${used} (expected ${expectHost}) in ${Date.now() - t} ms`);
    console.log(`   Transcript: ${String(text).slice(0, 300)}`);
  } catch (e) {
    failures++;
    console.log(`   FAIL: ${e.message}`);
  }
}

// 2. Normal path: should be Groq.
await run("2) Normal request (should use Groq)", "Groq");

// 3. Fallback path: Groq switched off, should use whisper-1 like before.
process.env.GROQ_STT_DISABLED = "true";
await run("3) Groq switched off (should fall back to OpenAI whisper-1)", "OpenAI whisper-1");
delete process.env.GROQ_STT_DISABLED;

line();
console.log(failures === 0 ? "ALL TESTS PASSED - safe to deploy." : `${failures} test(s) failed - don't deploy yet.`);
process.exit(failures === 0 ? 0 : 1);
