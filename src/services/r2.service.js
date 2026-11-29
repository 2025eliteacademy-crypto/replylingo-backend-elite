// Cloudflare R2: temporary drop-off for voice notes too big to send through
// Vercel (requests over 4.5MB are rejected by Vercel before our code runs).
//
// Flow: app asks /api/translate/upload-url -> PUTs the file straight to R2
// with a short-lived signed URL -> calls /api/translate/message with the
// object key -> we download it, translate, and DELETE it right away.
// A bucket lifecycle rule (delete after 1 day) removes anything a crash left.
// The bucket is private: only signed URLs can touch it.
//
// No AWS SDK: R2 speaks S3, and a presigned URL is just AWS Signature V4 in
// the query string (signPresignedUrl below, ~40 lines of node:crypto).
//
// Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET

import crypto from "node:crypto";

const UPLOAD_URL_TTL_SECONDS = 15 * 60; // time the app has to start the PUT
const SERVER_URL_TTL_SECONDS = 5 * 60; // our own GET/DELETE

export function isR2Configured() {
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET
  );
}

// RFC 3986 encoding, as SigV4 requires (encodeURIComponent leaves !'()* alone).
function rfc3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

/**
 * AWS SigV4 presigned URL (signed headers: host only, unsigned payload).
 * Exported for tests; use presignR2 in app code.
 */
export function signPresignedUrl({
  method,
  host,
  path, // already-built path, e.g. "/bucket/key" (each segment unencoded)
  accessKeyId,
  secretAccessKey,
  region,
  service = "s3",
  expiresSeconds,
  date = new Date(),
}) {
  const amzDate = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); // 20130524T000000Z
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;

  const canonicalPath = path
    .split("/")
    .map((segment) => rfc3986(segment))
    .join("/");

  const query = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expiresSeconds),
    "X-Amz-SignedHeaders": "host",
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${rfc3986(k)}=${rfc3986(query[k])}`)
    .join("&");

  const canonicalRequest = [
    method,
    canonicalPath,
    canonicalQuery,
    `host:${host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");

  const kDate = hmac(`AWS4${secretAccessKey}`, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  return `https://${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function presignR2(method, key, expiresSeconds) {
  return signPresignedUrl({
    method,
    host: `${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    path: `/${process.env.R2_BUCKET}/${key}`,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    region: "auto", // R2 ignores the region but SigV4 needs one
    expiresSeconds,
  });
}

const SAFE_EXT = /^[a-z0-9]{2,5}$/;

// Every upload lives under uploads/<uid>/, so a user can only ever point the
// translate call at their own files (checked in ownsKey).
export function newUploadKey(uid, ext) {
  const cleanExt = SAFE_EXT.test(String(ext || "").toLowerCase()) ? String(ext).toLowerCase() : "bin";
  const id = crypto.randomUUID();
  return `uploads/${uid}/${Date.now()}-${id}.${cleanExt}`;
}

export function ownsKey(uid, key) {
  return (
    typeof key === "string" &&
    key.startsWith(`uploads/${uid}/`) &&
    /^uploads\/[^/]+\/[A-Za-z0-9-]+\.[a-z0-9]{2,5}$/.test(key)
  );
}

export function createUploadUrl(key) {
  return { url: presignR2("PUT", key, UPLOAD_URL_TTL_SECONDS), expiresIn: UPLOAD_URL_TTL_SECONDS };
}

// -> Buffer, or throws with errorCode AUDIO_NOT_FOUND (expired/never uploaded).
export async function downloadUpload(key, { maxBytes }) {
  const res = await fetch(presignR2("GET", key, SERVER_URL_TTL_SECONDS));
  if (res.status === 404) {
    const err = new Error("Uploaded audio not found.");
    err.errorCode = "AUDIO_NOT_FOUND";
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`R2 download failed (${res.status}).`);
    err.errorCode = "STORAGE_ERROR";
    throw err;
  }
  const length = Number(res.headers.get("content-length") || 0);
  if (maxBytes && length > maxBytes) {
    const err = new Error("Audio file is too large.");
    err.errorCode = "AUDIO_TOO_LONG";
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}

// Never throws: deleting is cleanup; the lifecycle rule is the safety net.
export async function deleteUpload(key) {
  try {
    const res = await fetch(presignR2("DELETE", key, SERVER_URL_TTL_SECONDS), { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      console.error("[r2] delete failed:", res.status);
    }
  } catch (error) {
    console.error("[r2] delete failed:", error.message);
  }
}
