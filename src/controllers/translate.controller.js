import { transcribeAudio, WHISPER_MAX_BYTES } from "../services/whisper.service.js";
import {
  isR2Configured,
  newUploadKey,
  ownsKey,
  createUploadUrl,
  downloadUpload,
  deleteUpload,
} from "../services/r2.service.js";
import {
  detectLanguage,
  translateText,
} from "../services/openai.service.js";
import { generateTranslatedSpeech } from "../services/tts.service.js";
import { generateLongSpeech } from "../services/longSpeech.service.js";
import { getBrandingOutroBuffer } from "../services/brandingOutro.service.js";
import User from "../models/User.js";
import DeviceUsage from "../models/DeviceUsage.js";
import { DEFAULT_VOICE_ID, hasVoice } from "../config/voiceCatalog.js";
import { shouldSkipCharge } from "../utils/chargePolicy.js";
import { parseBuffer } from "music-metadata";
import TranslateCharge from "../models/TranslateCharge.js";
import { getIdempotencyKey } from "../utils/idempotency.js";
import {
  claimTextSlot,
  refundTextSlot,
} from "../services/textDailyLimit.service.js";

// Sanity guard on typed/pasted text (abuse protection, not a product limit).
const MAX_TEXT_CHARS = 2000;
// Dictation clips are short; this also keeps us under Vercel's 4.5MB body cap.
const MAX_DICTATION_BYTES = 4 * 1024 * 1024;

// Voice notes up to 15 minutes (was 3: "Audio too long" was a top failure
// reason). Longer ones, or files over Whisper's 25MB, are rejected with
// AUDIO_TOO_LONG - never cut. Big files reach us through R2 (see
// r2.service.js), not through Vercel's 4.5MB request limit.
const MAX_AUDIO_SECONDS = 15 * 60;

// Directional per-call AI cost estimate (Whisper transcription + GPT
// translation + Google Cloud TTS combined), from the earlier business
// audit's ~$0.04/call figure. This is NOT wired up to real OpenAI/
// Google Cloud billing — it's a rough constant for relative free-vs-premium
// cost comparison until real per-provider usage-based pricing is plugged
// in here (e.g. actual token counts * model price, actual audio characters *
// Google Cloud TTS per-character rate).
const ESTIMATED_COST_PER_CALL_USD = 0.04;

/* ------------------------------------------------------------------ */
/*  POST /api/translate/upload-url                                      */
/*  For voice notes too big to send through Vercel (4.5MB request cap):  */
/*  returns a short-lived signed URL; the app PUTs the file straight to  */
/*  the private R2 bucket, then calls /message with { audioKey }.        */
/* ------------------------------------------------------------------ */
export const createAudioUploadUrl = async (req, res) => {
  if (!isR2Configured()) {
    return res.status(503).json({
      success: false,
      message: "Large uploads are not available right now.",
      errorCode: "STORAGE_UNAVAILABLE",
    });
  }
  const size = Number(req.body?.size || 0);
  if (size > WHISPER_MAX_BYTES * 4) {
    // Even a trimmable format can't be cut down from this; don't take it.
    return res.status(413).json({
      success: false,
      message: "Audio file is too large.",
      errorCode: "AUDIO_TOO_LONG",
    });
  }
  const key = newUploadKey(req.user.uid, req.body?.ext);
  const { url, expiresIn } = createUploadUrl(key);
  return res.json({ success: true, key, uploadUrl: url, expiresIn });
};

/* ------------------------------------------------------------------ */
/*  POST /api/translate/message                                         */
/*  Audio arrives either as the multipart "audio" file (small notes) or  */
/*  as `audioKey` of a file the app already put in R2 (big notes). An    */
/*  R2 file is deleted as soon as this request ends, success or not.     */
/* ------------------------------------------------------------------ */
export const translateMessage = async (req, res) => {
  const audioKey =
    !req.file && typeof req.body?.audioKey === "string" ? req.body.audioKey.trim() : null;

  if (audioKey) {
    if (!isR2Configured() || !ownsKey(req.user.uid, audioKey)) {
      return res.status(400).json({
        success: false,
        message: "Invalid audio reference.",
        errorCode: "INVALID_AUDIO_KEY",
      });
    }
    try {
      const buffer = await downloadUpload(audioKey, { maxBytes: WHISPER_MAX_BYTES * 4 });
      req.audioInput = { buffer, name: audioKey, mimetype: null };
    } catch (error) {
      await deleteUpload(audioKey);
      const status =
        error.errorCode === "AUDIO_NOT_FOUND" ? 404 : error.errorCode === "AUDIO_TOO_LONG" ? 413 : 502;
      return res.status(status).json({
        success: false,
        message: error.message || "Could not read the uploaded audio.",
        errorCode: error.errorCode || "STORAGE_ERROR",
      });
    }
  } else if (req.file) {
    req.audioInput = {
      buffer: req.file.buffer,
      name: req.file.originalname,
      mimetype: req.file.mimetype,
    };
  }

  try {
    return await translateAudioInput(req, res);
  } finally {
    // The user's private audio never stays in storage after processing.
    if (audioKey) await deleteUpload(audioKey);
  }
};

const translateAudioInput = async (req, res) => {
  try {
    if (!req.audioInput?.buffer?.length) {
      return res.status(400).json({
        success: false,
        message: "Audio file is required.",
      });
    }

    let durationSeconds = 0;
    let audioBuffer = req.audioInput.buffer;
    const trimmedToSeconds = null; // notes are never cut any more
    try {
      const metadata = await parseBuffer(
        audioBuffer,
        req.audioInput.mimetype || undefined,
        { duration: true }
      );
      durationSeconds = metadata?.format?.duration ?? 0;
      console.log("Audio duration (s):", durationSeconds, "| bytes:", audioBuffer.length);
    } catch (durationError) {
      // Unknown duration is fine: nothing is rejected by duration any more.
      console.error("Could not read audio duration:", durationError.message);
    }

    // Over 15 minutes, or over Whisper's 25MB per-file limit: rejected
    // before any AI call (cost control). Never cut.
    if (durationSeconds > MAX_AUDIO_SECONDS || audioBuffer.length > WHISPER_MAX_BYTES) {
      return res.status(413).json({
        success: false,
        message: "Audio is too long. Please keep voice messages under 15 minutes.",
        errorCode: "AUDIO_TOO_LONG",
        maxSeconds: MAX_AUDIO_SECONDS,
      });
    }

    // 1. Speech -> Text
    let transcript;
    try {
      transcript = await transcribeAudio(audioBuffer, req.audioInput.name);
    } catch (err) {
      err.errorCode = err.errorCode || "WHISPER_ERROR";
      throw err;
    }

    const targetLanguage = req.body.targetLanguage || "English";
    const targetLanguageCode = req.body.targetLanguageCode || null;

    // 2. Detect Language, 3. Translate — tagged together since both are the
    // same logical "translation" stage for analytics purposes.
    let detectedLanguage, translatedText;
    try {
      detectedLanguage = await detectLanguage(transcript);
      translatedText = await translateText(
        transcript,
        detectedLanguage,
        targetLanguage,
        { concise: durationSeconds > 60 }
      );
    } catch (err) {
      err.errorCode = err.errorCode || "TRANSLATION_ERROR";
      throw err;
    }

    // 4. Look up the user's saved voice preference (falls back to default
    // if they haven't picked one, or if the doc lookup fails for any reason)
    let voiceId = DEFAULT_VOICE_ID;
    let isPremium = false;
    try {
      const user = await User.findOne({ uid: req.user.uid }).select("voiceId premium");
      if (user?.voiceId) voiceId = user.voiceId;
      isPremium = user?.premium ?? false;
    } catch (voiceLookupError) {
      console.error("Voice preference lookup failed, using default:", voiceLookupError);
    }

    console.log("VOICE USED:", voiceId);
    // generateTranslatedSpeech returns null (never throws for a provider
    // failure) when voice can't be produced: the transcript + translation are
    // still returned below as a text-only result. The try/catch only guards
    // against unexpected bugs, which degrade the same way.
    const isReply = req.body.isReply === "true" || req.body.isReply === true;
    // New app versions send voiceOnDemand for the inbound (listen-only)
    // translation: no voice is made now; the "Listen" button calls
    // /api/translate/speak only if the user taps it (saves TTS cost). Replies
    // always get their voice right away. Old app versions don't send the
    // flag and keep getting audio exactly as before.
    const voiceOnDemand =
      !isReply && (req.body.voiceOnDemand === "true" || req.body.voiceOnDemand === true);
    const languageHasVoice = hasVoice(targetLanguageCode, targetLanguage);

    let speechBuffer = null;
    if (!voiceOnDemand) {
      try {
        speechBuffer = await generateTranslatedSpeech(
          translatedText,
          targetLanguageCode,
          targetLanguage,
          voiceId
        );
      } catch (err) {
        console.error("Unexpected TTS error, degrading to text-only:", err.message);
        speechBuffer = null;
      }
    }

    // Spoken branding tag: appended only to the audio that's actually
    // destined to be shared back out (the reply leg — the client marks
    // this with `isReply`), and only for free-tier users. The inbound,
    // listen-only translation is never shared, so it's never branded —
    // and Pro users' audio is never touched. The original `speechBuffer`
    // is left untouched either way; a *new* buffer is built when branding
    // applies, matching the "never modify in place" requirement.
    let finalAudioBuffer = speechBuffer;
    let branded = false;

    // speechBuffer is null only for the rare fa/zu/ga text-only degrade path —
    // nothing to brand in that case.
    if (isReply && !isPremium && speechBuffer) {
      try {
        const outroBuffer = await getBrandingOutroBuffer(targetLanguage, targetLanguageCode, voiceId);
        finalAudioBuffer = outroBuffer ? Buffer.concat([speechBuffer, outroBuffer]) : speechBuffer;
        branded = Boolean(outroBuffer);
      } catch (brandingError) {
        // Branding is a nice-to-have on top of the core translation —
        // never let it block the user from getting their translated reply.
        console.error("Failed to append branding outro, sharing unbranded audio:", brandingError);
        finalAudioBuffer = speechBuffer;
      }
    }

    let remainingFreeTranslations = null;

    if (req.usage) {
      // No charge only for a REAL failure: a reply whose language normally has
      // a voice but the voice could not be produced. A reply in a text-only
      // language costs 1 credit like any other reply (see utils/chargePolicy.js).
      const skipCharge = shouldSkipCharge({
        isReply,
        hasAudio: Boolean(finalAudioBuffer),
        languageHasVoice,
      });

      // At most ONE charge per user action: the app re-sends the same
      // idempotency key on every retry, and the unique (uid, key) insert is
      // the atomic claim. A duplicate-key error means an earlier attempt of
      // this same action was already charged (its response just got lost on
      // the way to the phone), so this retry delivers the result for free.
      let chargeClaimed = false;
      let chargeAllowed = true;
      const idempotencyKey = getIdempotencyKey(req);
      // Never logs the key itself. Lets you confirm the proxy forwards it.
      console.log(
        "[idempotency] key via",
        req.get("x-idempotency-key") ? "header" : req.body?.idempotencyKey ? "form-field" : "NONE"
      );
      if (!skipCharge && idempotencyKey) {
        try {
          await TranslateCharge.create({ uid: req.user.uid, key: idempotencyKey });
          chargeClaimed = true;
        } catch (claimError) {
          if (claimError?.code === 11000) {
            chargeAllowed = false;
            console.log("Retry of an already-charged action - not charging again:", req.user.uid);
          } else {
            // Can't tell: charge as before rather than give the work away.
            console.error("[idempotency] claim failed (charging anyway):", claimError.message);
          }
        }
      }

      if (!skipCharge && chargeAllowed) {
       try {
        // Free tier = 3 credits: an uploaded/shared voice note costs 0.5, the
        // reply the user records costs 1 (on either screen). The in-app
        // sample never reaches the server, so it costs nothing.
        const usageCost = isReply ? 1 : 0.5;
        // Premium usage feeds only the daily abuse cap; free usage is the
        // lifetime allowance (see models/Usage.js).
        if (isPremium) {
          req.usage.premiumDailyCredits = (req.usage.premiumDailyCredits || 0) + usageCost;
        } else {
          req.usage.usageCredits += usageCost;
          // Same charge on the device record (when the app sent a device
          // id) — see middleware/usageLimit.js.
          if (req.deviceHash) {
            try {
              const updated = await DeviceUsage.findOneAndUpdate(
                { deviceHash: req.deviceHash },
                { $inc: { usageCredits: usageCost } },
                { returnDocument: "after" }
              );
              if (updated) req.deviceUsage = updated;
            } catch (deviceError) {
              console.error("[deviceUsage] charge failed (non-fatal):", deviceError.message);
            }
          }
        }
        req.usage.estimatedCostUsd = (req.usage.estimatedCostUsd || 0) + ESTIMATED_COST_PER_CALL_USD;
        await req.usage.save();
       } catch (chargeError) {
        // The charge didn't land: free the claim so the retry can charge.
        if (chargeClaimed) {
          await TranslateCharge.deleteOne({ uid: req.user.uid, key: idempotencyKey }).catch(() => {});
        }
        throw chargeError;
       }
      }

      if (!isPremium) {
        remainingFreeTranslations = Math.max(
          0,
          req.usage.freeLimit -
            Math.max(req.usage.usageCredits, req.deviceUsage?.usageCredits || 0)
        );
      }
    }

    return res.json({
      success: true,
      transcript,
      detectedLanguage,
      translatedText,
      audio: finalAudioBuffer ? finalAudioBuffer.toString("base64") : null,
      // With voiceOnDemand: "voice can be made on tap" (the language has one).
      audioAvailable: voiceOnDemand ? languageHasVoice : Boolean(finalAudioBuffer),
      voiceOnDemand,
      branded,
      remainingFreeTranslations,
      // Set only when a too-long note was cut: seconds that were translated.
      trimmed: trimmedToSeconds !== null,
      trimmedSeconds: trimmedToSeconds,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Translation failed.",
      errorCode: error.errorCode || "SERVER_ERROR",
    });
  }
};
/* ------------------------------------------------------------------ */
/*  POST /api/translate/speak                                           */
/*  The "Listen" button: voice for an already-translated text, made only */
/*  when the user taps it. No credit: the translation was already paid.  */
/*  Body: { text, targetLanguage, targetLanguageCode }                   */
/* ------------------------------------------------------------------ */
const MAX_SPEAK_CHARS = 20000;
// Vercel caps a response at 4.5MB; base64 adds a third.
const MAX_SPEAK_AUDIO_BYTES = Math.floor(3.2 * 1024 * 1024);

export const speakTranslation = async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  const targetLanguage = req.body?.targetLanguage || "English";
  const targetLanguageCode = req.body?.targetLanguageCode || null;

  if (!text) {
    return res.status(400).json({ success: false, message: "Text is required.", errorCode: "TEXT_REQUIRED" });
  }
  if (text.length > MAX_SPEAK_CHARS) {
    return res.status(413).json({ success: false, message: "Text is too long to voice.", errorCode: "VOICE_TOO_LONG" });
  }
  if (!hasVoice(targetLanguageCode, targetLanguage)) {
    return res.json({ success: true, audio: null, audioAvailable: false });
  }

  let voiceId = DEFAULT_VOICE_ID;
  try {
    const user = await User.findOne({ uid: req.user.uid }).select("voiceId");
    if (user?.voiceId) voiceId = user.voiceId;
  } catch (lookupError) {
    console.error("Voice preference lookup failed, using default:", lookupError.message);
  }

  try {
    const audio = await generateLongSpeech(text, targetLanguageCode, targetLanguage, voiceId);
    if (!audio) {
      return res.json({ success: true, audio: null, audioAvailable: false });
    }
    if (audio.length > MAX_SPEAK_AUDIO_BYTES) {
      return res.status(413).json({ success: false, message: "Text is too long to voice.", errorCode: "VOICE_TOO_LONG" });
    }
    return res.json({ success: true, audio: audio.toString("base64"), audioAvailable: true });
  } catch (error) {
    if (error.errorCode === "VOICE_TOO_LONG") {
      return res.status(413).json({ success: false, message: error.message, errorCode: "VOICE_TOO_LONG" });
    }
    console.error("Speak failed:", error);
    return res.status(500).json({ success: false, message: "Could not make the voice.", errorCode: "TTS_ERROR" });
  }
};

/* ------------------------------------------------------------------ */
/*  Text translation (Text tab, text replies, dictation)                */
/*  POST /api/translate/text                                            */
/*                                                                      */
/*  Input: `text` (string)  OR  an `audio` file (dictation: Whisper      */
/*  first, then translate). No TTS, no voice credits. Capped per day:    */
/*  50 for free users, 100 for Pro (see textDailyLimit.service.js).      */
/* ------------------------------------------------------------------ */
export const translateTextMessage = async (req, res) => {
  const uid = req.user.uid;

  const rawText = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  const hasAudio = Boolean(req.file);

  if (!rawText && !hasAudio) {
    return res.status(400).json({
      success: false,
      message: "Text or audio is required.",
      errorCode: "TEXT_REQUIRED",
    });
  }
  if (rawText.length > MAX_TEXT_CHARS) {
    return res.status(400).json({
      success: false,
      message: `Text is too long (max ${MAX_TEXT_CHARS} characters).`,
      errorCode: "TEXT_TOO_LONG",
    });
  }
  if (hasAudio && req.file.buffer.length > MAX_DICTATION_BYTES) {
    return res.status(413).json({
      success: false,
      message: "Audio is too long. Please keep dictation short.",
      errorCode: "AUDIO_TOO_LONG",
    });
  }

  let claimed = false;
  try {
    // Pro users get a higher daily cap than free users.
    let isPremium = false;
    try {
      const user = await User.findOne({ uid }).select("premium");
      isPremium = user?.premium ?? false;
    } catch (lookupError) {
      console.error("Premium lookup failed for text limit, using free cap:", lookupError.message);
    }

    const claim = await claimTextSlot(uid, isPremium);
    if (!claim.ok) {
      return res.status(429).json({
        success: false,
        message: "You've hit today's text translation limit. Please come back tomorrow.",
        errorCode: "TEXT_DAILY_LIMIT_REACHED",
      });
    }
    claimed = true;

    // Dictation: speech -> text first (the transcript is what gets translated
    // and is also returned so the app can fill the input box).
    let sourceText = rawText;
    if (hasAudio) {
      try {
        sourceText = (await transcribeAudio(req.file.buffer, req.file.originalname)) || "";
      } catch (err) {
        err.errorCode = err.errorCode || "WHISPER_ERROR";
        throw err;
      }
      sourceText = sourceText.trim();
      if (!sourceText) {
        await refundTextSlot(uid);
        claimed = false;
        return res.status(422).json({
          success: false,
          message: "No speech was detected. Please try again.",
          errorCode: "NO_SPEECH_DETECTED",
        });
      }
    }

    const targetLanguage = req.body.targetLanguage || "English";
    const requestedSource = String(req.body.sourceLanguageCode || "").trim().toLowerCase();

    let detectedLanguage;
    let translatedText;
    try {
      detectedLanguage =
        requestedSource && requestedSource !== "auto"
          ? requestedSource
          : await detectLanguage(sourceText);
      translatedText = await translateText(sourceText, detectedLanguage, targetLanguage);
    } catch (err) {
      err.errorCode = err.errorCode || "TRANSLATION_ERROR";
      throw err;
    }

    return res.json({
      success: true,
      sourceText,
      detectedLanguage,
      translatedText,
    });
  } catch (error) {
    console.error(error);
    // The user got nothing: give the slot back.
    if (claimed) await refundTextSlot(uid);

    return res.status(500).json({
      success: false,
      message: "Translation failed.",
      errorCode: error.errorCode || "SERVER_ERROR",
    });
  }
};
