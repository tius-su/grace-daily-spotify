import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { google } from 'googleapis';
import { EdgeTTS } from 'node-edge-tts';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync, createReadStream, unlinkSync, readFileSync } from 'fs';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─────────────────────────────────────────────────────────────────────────────
// 1. LOAD ENVIRONMENT VARIABLES
// ─────────────────────────────────────────────────────────────────────────────
const envLocalPath = path.join(__dirname, '../grace-daily/.env.local');
if (existsSync(envLocalPath)) {
  const envContent = readFileSync(envLocalPath, 'utf-8');
  envContent.split('\n').forEach(line => {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?$/);
    if (match) {
      const key = match[1];
      let value = (match[2] || '').trim();
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = value;
    }
  });
  console.log('[Env] Loaded from grace-daily/.env.local');
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. VALIDATE CREDENTIALS
// ─────────────────────────────────────────────────────────────────────────────
const r2AccountId       = process.env.R2_ACCOUNT_ID;
const r2AccessKeyId     = process.env.R2_ACCESS_KEY_ID;
const r2SecretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
const r2BucketName      = process.env.R2_BUCKET_NAME;
const r2PublicUrl       = (process.env.R2_PUBLIC_URL || process.env.NEXT_PUBLIC_R2_PUBLIC_URL || '').replace(/\/$/, '');
const telegramBotToken  = process.env.TELEGRAM_BOT_TOKEN;
const telegramChatId    = process.env.TELEGRAM_CHAT_ID;
const ytRefreshToken    = process.env.YOUTUBE_REFRESH_TOKEN;

// Optional social sharing
const fbPageId          = process.env.FACEBOOK_PAGE_ID;
const fbAccessToken     = process.env.FACEBOOK_PAGE_ACCESS_TOKEN;
const igUserId          = process.env.INSTAGRAM_USER_ID;

let clientId     = process.env.YOUTUBE_CLIENT_ID;
let clientSecret = process.env.YOUTUBE_CLIENT_SECRET;

// Fallback: read client_secret from file (for local dev)
if (!clientId || !clientSecret) {
  const clientSecretPath = path.join(
    __dirname,
    '../grace-daily/client_secret_249330727164-v7hffhfcl06afqhqk0jhujiqf792631b.apps.googleusercontent.com.json'
  );
  if (existsSync(clientSecretPath)) {
    try {
      const creds = JSON.parse(readFileSync(clientSecretPath, 'utf8'));
      clientId     = creds.installed.client_id;
      clientSecret = creds.installed.client_secret;
      console.log('[YouTube] Loaded credentials from client_secret JSON file.');
    } catch (e) {
      console.warn('⚠️ Failed to parse client_secret JSON:', e.message);
    }
  }
}

if (!r2AccountId || !r2AccessKeyId || !r2SecretAccessKey || !r2BucketName || !r2PublicUrl) {
  console.error('❌ Missing Cloudflare R2 credentials.');
  process.exit(1);
}

if (!clientId || !clientSecret || !ytRefreshToken) {
  console.error('❌ Missing YouTube OAuth2 credentials (YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN).');
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. INITIALIZE FIREBASE
// ─────────────────────────────────────────────────────────────────────────────
function parseServiceAccountJson(raw) {
  if (!raw) return null;
  const candidates = [raw, raw.trim()];

  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      if (decoded.trim().startsWith('{')) {
        candidates.push(decoded, decoded.trim());
      }
    } catch {}
  }

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    candidates.push(trimmed.slice(1, -1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      return typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
    } catch {}
  }

  for (const candidate of candidates) {
    try {
      const normalized = candidate.replace(
        /"private_key"\s*:\s*"([\s\S]*?)"\s*,\s*"client_email"/,
        (_match, privateKey) =>
          `"private_key": "${privateKey.replace(/\r?\n/g, '\\n')}",\n  "client_email"`
      );
      const parsed = JSON.parse(normalized);
      return typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
    } catch {}
  }

  return null;
}

let firebaseApp = null;
let db = null;
const serviceAccountPath = path.join(__dirname, '../service-account.json');

let serviceAccountObj = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  serviceAccountObj = parseServiceAccountJson(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (serviceAccountObj) console.log('[Firebase] Parsed service account from FIREBASE_SERVICE_ACCOUNT_JSON.');
}
if (!serviceAccountObj && existsSync(serviceAccountPath)) {
  try {
    serviceAccountObj = JSON.parse(readFileSync(serviceAccountPath, 'utf-8'));
    console.log(`[Firebase] Initialized via local service-account.json`);
  } catch (e) {
    console.warn(`[Firebase] Local service-account.json read error:`, e.message);
  }
}

if (serviceAccountObj) {
  try {
    firebaseApp = initializeApp({ credential: cert(serviceAccountObj) });
    db = getFirestore(firebaseApp);
    console.log('[Firebase] Connected to Firestore.');
  } catch (err) {
    console.warn('[Firebase] Initialization error, using Cloudflare R2 only:', err.message);
    db = null;
  }
} else {
  console.log('[Firebase] ℹ️ Service account not found or invalid format. Operating in Cloudflare R2-only mode.');
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. INITIALIZE R2 AND YOUTUBE
// ─────────────────────────────────────────────────────────────────────────────
const s3 = new S3Client({
  endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: r2AccessKeyId, secretAccessKey: r2SecretAccessKey },
  region: 'auto',
});

const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, 'http://localhost');
oauth2Client.setCredentials({ refresh_token: ytRefreshToken });
const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

// Ensure temp and assets directories exist
const tempDir   = path.join(__dirname, 'temp');
const assetsDir = path.join(__dirname, 'assets');
if (!existsSync(tempDir))   mkdirSync(tempDir);
if (!existsSync(assetsDir)) mkdirSync(assetsDir);

// ─────────────────────────────────────────────────────────────────────────────
// 5. HELPER FUNCTIONS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * FIX: Use Asia/Jakarta timezone — previous version used server local time (UTC in GitHub Actions),
 * causing the script to search for yesterday's data when running at 22:30 UTC (= 05:30 WIB next day).
 */
function formatDate(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function getIndonesianDateString(date) {
  const months = ['Januari','Februari','Maret','April','Mei','Juni',
                  'Juli','Agustus','September','Oktober','November','Desember'];
  const days = ['Minggu','Senin','Selasa','Rabu','Kamis','Jumat','Sabtu'];
  // Use Intl to get correct Jakarta day/date
  const jakartaFormatter = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return jakartaFormatter.format(date);
}

function cleanHtmlToText(html) {
  if (!html) return '';
  let text = html;
  text = text.replace(/<\/h[1-6]>/gi, '. ');
  text = text.replace(/<\/p>/gi, '\n');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<blockquote[^>]*>/gi, ' Kutipan: "');
  text = text.replace(/<\/blockquote>/gi, '" ');
  text = text.replace(/<[^>]*>/g, ' ');
  text = text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
  text = text.replace(/[#*_\[\]()\-+=:,]/g, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

async function downloadFileFromUrl(url, dest) {
  if (!url) throw new Error("No URL provided to downloadFileFromUrl");
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://www.gracedaily.my.id').replace(/\/$/, '');
  const targetUrl = url.startsWith('http') ? url : `${appUrl}${url.startsWith('/') ? '' : '/'}${url}`;

  const response = await fetch(targetUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  });
  if (!response.ok) {
    throw new Error(`Download failed: HTTP ${response.status} ${response.statusText}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());

  // Check if buffer is SVG (or text/XML banner) and rasterize to 1080p PNG for FFmpeg
  const head = buffer.subarray(0, 100).toString('utf8').trim();
  if (head.startsWith('<?xml') || head.startsWith('<svg') || head.includes('<svg')) {
    console.log('[Banner] Rasterizing SVG banner to 1920x1080 PNG...');
    await sharp(buffer).resize(1920, 1080, { fit: 'cover' }).png().toFile(dest);
    return;
  }

  // Ensure standard raster image (WebP, JPG, PNG) is valid 1080p
  try {
    await sharp(buffer).resize(1920, 1080, { fit: 'cover' }).jpeg({ quality: 92 }).toFile(dest);
  } catch (err) {
    // If sharp fails to parse, write raw buffer as fallback
    writeFileSync(dest, buffer);
  }
}

function isInvalidOrDemoDevotion(data) {
  if (!data) return true;
  if (!data.title || !data.body) return true;
  const text = `${data.title} ${data.body}`;
  return text.includes("Mode demo aktif") ||
         text.includes("Tambahkan DEEPSEEK_API_KEY") ||
         data.isDemoPlaceholder === true;
}

async function uploadToR2(localPath, key, contentType) {
  await s3.send(new PutObjectCommand({
    Bucket: r2BucketName,
    Key: key,
    Body: createReadStream(localPath),
    ContentType: contentType,
    CacheControl: 'public, max-age=2592000',
  }));
}

async function downloadR2Json(r2Key) {
  try {
    const response = await s3.send(new GetObjectCommand({
      Bucket: r2BucketName,
      Key: r2Key,
    }));
    if (!response.Body) return null;
    const buffer = Buffer.from(await response.Body.transformToByteArray());
    if (response.ContentEncoding === 'gzip' || (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b)) {
      const decompressed = zlib.gunzipSync(buffer);
      return JSON.parse(decompressed.toString('utf8'));
    }
    return JSON.parse(buffer.toString('utf8'));
  } catch (err) {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. FIREBASE & R2 DATA FETCHERS
// ─────────────────────────────────────────────────────────────────────────────

function toJakartaDateStr(isoOrDate) {
  if (!isoOrDate) return null;
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function isBlockedStaticBanner(url) {
  if (!url || typeof url !== 'string') return true;
  return /\/api\/admin\/generate-image|\/hero\/|logo\.png|cover\.(jpg|png)|Grace-Daily\.jpg|graced-logo\.jpg/i.test(url);
}

async function prepareYoutubeBannerImage(candidates, fallbackR2Key, outputJpgPath) {
  const validUrls = candidates.filter(u => !isBlockedStaticBanner(u));
  if (fallbackR2Key) {
    validUrls.push(`https://www.gracedaily.my.id/api/media/public?key=${encodeURIComponent(fallbackR2Key)}&aspect=1:1`);
  }

  for (const rawUrl of validUrls) {
    try {
      let url = rawUrl.startsWith('/') ? `https://www.gracedaily.my.id${rawUrl}` : rawUrl;
      if (url.includes('/api/media/public')) {
        const parsed = new URL(url);
        parsed.searchParams.delete('t');
        parsed.searchParams.set('aspect', '1:1');
        url = parsed.toString();
      }

      const resp = await fetch(url);
      if (!resp.ok) continue;
      let buf = Buffer.from(await resp.arrayBuffer());
      const head = buf.subarray(0, 200).toString('utf8').trimStart();
      if (head.startsWith('<svg') || head.startsWith('<?xml')) {
        const match = buf.toString('utf8').match(/data:image\/[a-zA-Z0-9+.-]+;base64,([A-Za-z0-9+/=]+)/);
        if (!match) continue;
        buf = Buffer.from(match[1], 'base64');
      }

      await sharp(buf)
        .resize(1280, 720, { fit: 'cover', position: 'center' })
        .jpeg({ quality: 90 })
        .toFile(outputJpgPath);

      console.log(`[Banner] ✅ Prepared 1280x720 real banner from ${url}`);
      return outputJpgPath;
    } catch (e) {
      console.warn(`[Banner] Candidate failed (${rawUrl}): ${e.message}`);
    }
  }

  throw new Error('Banner artikel asli tidak ditemukan atau gagal diunduh (fallback logo statis diblokir).');
}

/**
 * Fetch 05:00 WIB published devotion from Cloudflare R2 (zero Firebase).
 */
async function fetchDevotion(dateStr) {
  const r2Key = `devotions/golden-${dateStr}-05.json`;
  const item = await downloadR2Json(r2Key);
  if (item && item.title && !isInvalidOrDemoDevotion(item)) {
    console.log(`[R2] ✅ Devotion found via "${r2Key}": "${item.title}"`);
    return item;
  }
  console.warn(`[R2] ⚠️ No valid 05:00 devotion found in "${r2Key}".`);
  return null;
}

async function fetchBlogPosts(dateStr) {
  const posts = [];
  try {
    const articlesIndex = await downloadR2Json('articles/index.json');
    if (Array.isArray(articlesIndex)) {
      const matches = articlesIndex.filter(a => {
        if (!a) return false;
        if (a.contentDayKey === dateStr) return true;
        return toJakartaDateStr(a.createdAt || a.publishedAt) === dateStr;
      });
      for (const m of matches) {
        const fullArticle = await downloadR2Json(`articles/${m.id}.json`) || m;
        if (fullArticle && !isInvalidOrDemoDevotion(fullArticle)) {
          posts.push(fullArticle);
        }
      }
      if (posts.length > 0) {
        console.log(`[R2] ✅ Found ${posts.length} blog post(s) via R2 articles/index.json`);
      }
    }
  } catch (e) {
    console.warn('[R2] fetchBlogPosts via R2 failed:', e.message);
  }
  return posts;
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. ASSETS & VIDEO GENERATION
// ─────────────────────────────────────────────────────────────────────────────
async function ensureBgMusic() {
  const bgMusicPath = path.join(assetsDir, 'bg-music.mp3');
  if (existsSync(bgMusicPath)) {
    try {
      const header = readFileSync(bgMusicPath, 'utf8').slice(0, 100);
      if (!header.includes('<!DOCTYPE') && !header.includes('<html') && statSync(bgMusicPath).size > 1000) {
        return bgMusicPath;
      }
      console.warn('⚠️ Existing bg-music.mp3 is corrupt/HTML. Removing it...');
      await fs.unlink(bgMusicPath).catch(() => {});
    } catch {}
  }
  return null;
}

function mixAndCreateVideo(imagePath, ttsPath, bgMusicPath, outputPath) {
  try {
    console.log(`[FFmpeg] Building video: ${path.basename(outputPath)}`);
    execSync('ffmpeg -version', { stdio: 'ignore' });

    let hasBgMusic = false;
    if (bgMusicPath && existsSync(bgMusicPath)) {
      try {
        const header = readFileSync(bgMusicPath, 'utf8').slice(0, 100);
        if (!header.includes('<!DOCTYPE') && !header.includes('<html') && statSync(bgMusicPath).size > 1000) {
          hasBgMusic = true;
        }
      } catch {}
    }

    let cmd;
    if (hasBgMusic) {
      cmd = `ffmpeg -nostdin -y -loop 1 -framerate 2 -i "${imagePath}" -i "${ttsPath}" -i "${bgMusicPath}" ` +
        `-filter_complex "[2:a]volume=0.15[bg];[1:a][bg]amix=inputs=2:duration=first[a]" ` +
        `-map 0:v -map "[a]" -c:v libx264 -preset ultrafast -tune stillimage -c:a aac -b:a 192k -pix_fmt yuv420p -shortest "${outputPath}"`;
    } else {
      console.log('[FFmpeg] Background music unavailable or disabled. Creating video with clean voice audio.');
      cmd = `ffmpeg -nostdin -y -loop 1 -framerate 2 -i "${imagePath}" -i "${ttsPath}" ` +
        `-c:v libx264 -preset ultrafast -tune stillimage -c:a aac -b:a 192k -pix_fmt yuv420p -shortest "${outputPath}"`;
    }

    execSync(cmd, { stdio: 'inherit' });
    console.log(`[FFmpeg] ✅ Video created: ${path.basename(outputPath)}`);
    return true;
  } catch (e) {
    console.error('❌ FFmpeg failed:', e.message);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. PLATFORM UPLOAD FUNCTIONS
// ─────────────────────────────────────────────────────────────────────────────

/** Upload video to YouTube and set custom 16:9 article banner thumbnail */
async function uploadToYouTube(videoPath, title, description, thumbnailPath) {
  console.log(`[YouTube] Uploading: "${title}"`);
  const res = await youtube.videos.insert({
    part: 'snippet,status',
    requestBody: {
      snippet: {
        title: title.slice(0, 100),
        description,
        categoryId: '22',
        defaultLanguage: 'id',
        defaultAudioLanguage: 'id',
      },
      status: {
        privacyStatus: 'public',
        selfDeclaredMadeForKids: false,
      },
    },
    media: { body: createReadStream(videoPath) },
  });
  const videoId = res.data.id;
  const ytUrl = `https://www.youtube.com/watch?v=${videoId}`;
  console.log(`[YouTube] ✅ Uploaded: ${ytUrl}`);

  if (thumbnailPath && existsSync(thumbnailPath)) {
    try {
      await youtube.thumbnails.set({
        videoId,
        media: { mimeType: 'image/jpeg', body: createReadStream(thumbnailPath) },
      });
      console.log(`[YouTube] ✅ Custom banner thumbnail set for ${videoId}`);
    } catch (thumbErr) {
      console.warn(`[YouTube] ⚠️ Failed setting thumbnail for ${videoId}: ${thumbErr.message}`);
    }
  }

  return ytUrl;
}

/**
 * Share video to Facebook Pages using file_url (R2 public URL).
 * Requires env vars: FACEBOOK_PAGE_ID, FACEBOOK_PAGE_ACCESS_TOKEN
 */
async function shareToFacebook(videoR2Url, title, description) {
  if (!fbPageId || !fbAccessToken) {
    console.log('[Facebook] Missing FACEBOOK_PAGE_ID or FACEBOOK_PAGE_ACCESS_TOKEN — skipping.');
    return null;
  }

  console.log('[Facebook] Uploading video to Page...');
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${fbPageId}/videos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        file_url: videoR2Url,
        title: title.slice(0, 255),
        description: description.slice(0, 2000),
        published: true,
        access_token: fbAccessToken,
      }),
    });

    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(data.error?.message || `HTTP ${res.status}`);
    }

    const fbUrl = `https://www.facebook.com/video/${data.id}`;
    console.log(`[Facebook] ✅ Video published: ${fbUrl}`);
    return fbUrl;
  } catch (e) {
    console.error('[Facebook] ❌ Upload failed:', e.message);
    throw e;
  }
}

/**
 * Share video as Instagram Reels using R2 public URL.
 * Requires env vars: INSTAGRAM_USER_ID, FACEBOOK_PAGE_ACCESS_TOKEN
 * Note: Instagram processes videos asynchronously — polls for up to 5 minutes.
 */
async function shareToInstagram(videoR2Url, caption) {
  if (!igUserId || !fbAccessToken) {
    console.log('[Instagram] Missing INSTAGRAM_USER_ID or FACEBOOK_PAGE_ACCESS_TOKEN — skipping.');
    return null;
  }

  console.log('[Instagram] Creating Reels media container...');
  try {
    // Step 1: Create media container
    const containerRes = await fetch(`https://graph.facebook.com/v21.0/${igUserId}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        media_type: 'REELS',
        video_url: videoR2Url,
        caption: caption.slice(0, 2200),
        access_token: fbAccessToken,
      }),
    });

    const containerData = await containerRes.json();
    if (!containerRes.ok || containerData.error) {
      throw new Error(containerData.error?.message || `Container creation HTTP ${containerRes.status}`);
    }
    const creationId = containerData.id;
    console.log(`[Instagram] Container created: ${creationId} — waiting for processing...`);

    // Step 2: Poll for processing status (max 5 min)
    let status = 'IN_PROGRESS';
    let attempts = 0;
    const maxAttempts = 20; // 20 × 15s = 5 minutes max wait

    while (status === 'IN_PROGRESS' && attempts < maxAttempts) {
      await new Promise(r => setTimeout(r, 15000)); // wait 15 seconds
      attempts++;

      const statusRes = await fetch(
        `https://graph.facebook.com/v21.0/${creationId}?fields=status_code&access_token=${fbAccessToken}`
      );
      const statusData = await statusRes.json();
      status = statusData.status_code || 'ERROR';
      console.log(`[Instagram] Status: ${status} (${attempts}/${maxAttempts})`);

      if (status === 'ERROR') {
        throw new Error(`Instagram media processing error: ${JSON.stringify(statusData)}`);
      }
    }

    if (status !== 'FINISHED') {
      throw new Error(`Instagram media processing timeout after ${maxAttempts} attempts. Last status: ${status}`);
    }

    // Step 3: Publish the Reel
    console.log('[Instagram] Publishing Reel...');
    const publishRes = await fetch(`https://graph.facebook.com/v21.0/${igUserId}/media_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ creation_id: creationId, access_token: fbAccessToken }),
    });

    const publishData = await publishRes.json();
    if (!publishRes.ok || publishData.error) {
      throw new Error(publishData.error?.message || `Publish HTTP ${publishRes.status}`);
    }

    console.log(`[Instagram] ✅ Reel published. Media ID: ${publishData.id}`);
    return publishData.id;
  } catch (e) {
    console.error('[Instagram] ❌ Failed:', e.message);
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. TELEGRAM REPORTER
// ─────────────────────────────────────────────────────────────────────────────
async function sendTelegramMessage(text) {
  if (!telegramBotToken || !telegramChatId) {
    console.warn('⚠️ TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing — skipping notification.');
    return;
  }
  const url = `https://api.telegram.org/bot${telegramBotToken}/sendMessage`;
  const postData = JSON.stringify({
    chat_id: telegramChatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });

  return new Promise(resolve => {
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
    }, res => { resolve(); });
    req.on('error', () => resolve());
    req.write(postData);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. R2 CLEANUP (delete videos older than 3 days)
// ─────────────────────────────────────────────────────────────────────────────
async function cleanupOldVideos() {
  console.log('[Cleanup] Scanning R2 for expired videos...');
  const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
  try {
    const listResult = await s3.send(new ListObjectsV2Command({
      Bucket: r2BucketName,
      Prefix: 'videos/',
    }));

    if (!listResult.Contents || listResult.Contents.length === 0) {
      console.log('[Cleanup] No video files found.');
      return;
    }

    let deletedCount = 0;
    for (const item of listResult.Contents) {
      if (item.Key === 'videos/') continue;
      const lastModified = new Date(item.LastModified).getTime();
      if (lastModified < threeDaysAgo) {
        console.log(`[Cleanup] Deleting expired: ${item.Key}`);
        await s3.send(new DeleteObjectCommand({ Bucket: r2BucketName, Key: item.Key }));
        deletedCount++;
      }
    }
    console.log(`[Cleanup] Deleted ${deletedCount} expired video(s).`);
  } catch (e) {
    console.warn('⚠️ Video cleanup failed:', e.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. MAIN EXECUTION FLOW
// ─────────────────────────────────────────────────────────────────────────────
async function synthesizeTtsWithRetry(voice, text, outputPath, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const tts = new EdgeTTS({ voice, timeout: 120_000 });
      await tts.ttsPromise(text, outputPath);
      return;
    } catch (err) {
      console.warn(`[TTS] ${voice} synthesis attempt ${attempt} failed: ${err.message}`);
      if (attempt === maxRetries) throw err;
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}

async function main() {
  const customDate = (process.env.PODCAST_DATE || '').trim();
  const targetDate = customDate && /^\d{4}-\d{2}-\d{2}$/.test(customDate)
    ? new Date(`${customDate}T12:00:00+07:00`)
    : new Date();
  // FIX: formatDate() now uses Asia/Jakarta timezone
  const dateStr     = customDate && /^\d{4}-\d{2}-\d{2}$/.test(customDate) ? customDate : formatDate(targetDate);
  const dateIndoStr = getIndonesianDateString(targetDate);

  console.log('\n=========================================');
  console.log(`🎬  YouTube Video Generator`);
  console.log(`📅  Date (WIB): ${dateStr}`);
  console.log(`📅  Date (ID):  ${dateIndoStr}`);
  console.log('=========================================\n');

  const bgMusicFile = await ensureBgMusic();
  if (!bgMusicFile) {
    console.log('[Assets] Background music not available or disabled. Continuing with voice-only video.');
  }

  // Load cover/logo image
  const selfCoverPath     = path.join(assetsDir, 'default-cover.jpg');
  const directLogoPath    = path.join(__dirname, 'Grace-Daily.jpg');
  const defaultCoverPath  = path.join(__dirname, '../grace-daily/public/graced-logo.jpg');
  const fallbackCoverPath = path.join(__dirname, '../grace-daily/Grace-Daily.jpg');
  let localImagePath = existsSync(selfCoverPath) ? selfCoverPath
    : existsSync(directLogoPath) ? directLogoPath
    : existsSync(defaultCoverPath) ? defaultCoverPath
    : existsSync(fallbackCoverPath) ? fallbackCoverPath
    : null;

  const successList = [];
  const errorList   = [];

  // ── A. DEVOTION VIDEO ───────────────────────────────────────────────────
  try {
    // FIX: Collection was 'devotions' — now correctly 'daily_devotions'
    const devotion = await fetchDevotion(dateStr);
    if (devotion) {
      console.log(`[Devotion] Found: "${devotion.title}"`);
      const title     = `Renungan Harian: ${devotion.title || 'Hari Ini'}`;
      const cleanBody  = cleanHtmlToText(devotion.body);
      const cleanPrayer = cleanHtmlToText(devotion.prayer);

      const fullText = `Renungan Harian Grace Daily, ${dateIndoStr}. ` +
        `Judul: ${devotion.title || 'Hari Ini'}. ` +
        `Ayat hari ini diambil dari ${devotion.verseRef || ''}, yang berbunyi: ${devotion.verseText || ''}. ` +
        `Mari kita dengarkan renungannya. ` +
        `${cleanBody} ` +
        (cleanPrayer ? `Mari kita bersatu di dalam doa. ${cleanPrayer}` : '');

      const cleanText    = cleanHtmlToText(fullText);
      const tempTtsPath  = path.join(tempDir, `devotion-${dateStr}.mp3`);

      console.log('[Devotion] Synthesizing speech (id-ID-GadisNeural)...');
      await synthesizeTtsWithRetry('id-ID-GadisNeural', cleanText, tempTtsPath);
      console.log('[Devotion] Speech synthesis complete.');

      // Resolve real article banner image (static logo fallback blocked!)
      const tempImagePath = path.join(tempDir, `devotion-${dateStr}.jpg`);
      const videoImagePath = await prepareYoutubeBannerImage(
        [devotion.bannerUrl, devotion.imageUrl],
        `daily-banners/golden-${dateStr}-05.webp`,
        tempImagePath
      );
      const devotionImgDownloaded = true;

      // Generate video
      const tempVideoPath = path.join(tempDir, `devotion-${dateStr}.mp4`);
      const mixSuccess = mixAndCreateVideo(videoImagePath, tempTtsPath, bgMusicFile, tempVideoPath);
      if (!mixSuccess) throw new Error('FFmpeg video compilation failed.');

      // Upload to R2 first (needed for Facebook & Instagram)
      const r2Key  = `videos/devotion-${dateStr}.mp4`;
      console.log('[Devotion] Uploading MP4 to R2...');
      await uploadToR2(tempVideoPath, r2Key, 'video/mp4');
      const r2VideoUrl = `${r2PublicUrl}/${r2Key}`;
      console.log(`[Devotion] R2 URL: ${r2VideoUrl}`);

      // Upload to YouTube
      const ytDesc = `${title}\n\nAyat Hari Ini: ${devotion.verseRef || ''}\n\n` +
        `${devotion.verseText || ''}\n\n${cleanBody.substring(0, 500)}\n\n` +
        `Baca renungan lengkap & artikel Kristen setiap hari:\n👉 https://gracedaily.my.id\n\n` +
        `#renunganharian #alkitab #kristen #gracedaily #devotional`;
      const ytUrl = await uploadToYouTube(tempVideoPath, `${title} - ${dateIndoStr}`, ytDesc, videoImagePath);

      const successEntry = { type: 'Renungan', title: devotion.title, ytUrl, r2Url: r2VideoUrl };

      // Share to Facebook Pages
      try {
        const fbUrl = await shareToFacebook(r2VideoUrl, `${title} - ${dateIndoStr}`, ytDesc);
        if (fbUrl) successEntry.fbUrl = fbUrl;
      } catch (fbErr) {
        console.error('[Devotion/Facebook] Failed:', fbErr.message);
        errorList.push(`Devotion Facebook: ${fbErr.message}`);
      }

      // Share to Instagram Reels
      const igCaption = `${title}\n\nAyat: ${devotion.verseRef || ''}\n"${(devotion.verseText || '').substring(0, 100)}"\n\n` +
        `Baca selengkapnya di gracedaily.my.id\n\n#renunganharian #kristen #gracedaily #alkitab #devotional`;
      try {
        const igMediaId = await shareToInstagram(r2VideoUrl, igCaption);
        if (igMediaId) successEntry.igMediaId = igMediaId;
      } catch (igErr) {
        console.error('[Devotion/Instagram] Failed:', igErr.message);
        errorList.push(`Devotion Instagram: ${igErr.message}`);
      }

      successList.push(successEntry);

      // Cleanup temp files
      if (existsSync(tempTtsPath)) unlinkSync(tempTtsPath);
      if (devotionImgDownloaded && existsSync(tempImagePath)) unlinkSync(tempImagePath);
      if (existsSync(tempVideoPath)) unlinkSync(tempVideoPath);

    } else {
      console.log(`[Devotion] No daily_devotions/${dateStr} found — skipping.`);
    }
  } catch (e) {
    console.error('❌ Devotion video failed:', e.message);
    errorList.push(`Renungan Harian: ${e.message}`);
  }

  // ── B. BLOG ARTICLE VIDEOS ──────────────────────────────────────────────
  try {
    const articles = await fetchBlogPosts(dateStr);
    if (articles.length > 0) {
      console.log(`\n[Blog] Found ${articles.length} article(s).`);

      for (const article of articles) {
        console.log(`\n[Blog] Processing: "${article.title}"`);
        try {
          const title       = `Artikel: ${article.title || 'Hari Ini'}`;
          const cleanExcerpt = cleanHtmlToText(article.excerpt);
          const cleanBody    = cleanHtmlToText(article.body);
          const author      = article.authorName || 'Grace Daily';

          const fullText = `Artikel Blog Grace Daily, ${dateIndoStr}. ` +
            `Judul: ${article.title || 'Hari Ini'}. ` +
            `Ditulis oleh: ${author}. ` +
            (cleanExcerpt ? `Ringkasan: ${cleanExcerpt}. ` : '') +
            `Berikut adalah isi artikel selengkapnya. ${cleanBody}`;

          const cleanText   = cleanHtmlToText(fullText);
          const tempTtsPath = path.join(tempDir, `blog-${article.id}.mp3`);

          console.log('[Blog] Synthesizing speech (id-ID-ArdiNeural)...');
          await synthesizeTtsWithRetry('id-ID-ArdiNeural', cleanText, tempTtsPath);
          console.log('[Blog] Speech synthesis complete.');

          const tempImagePath = path.join(tempDir, `blog-${article.id}.jpg`);
          const videoImagePath = await prepareYoutubeBannerImage(
            [article.bannerUrl, article.imageUrl, article.illustrationUrl],
            `blog-banners/${article.id}.webp`,
            tempImagePath
          );
          const blogImgDownloaded = true;

          const tempVideoPath = path.join(tempDir, `blog-${article.id}.mp4`);
          const mixSuccess = mixAndCreateVideo(videoImagePath, tempTtsPath, bgMusicFile, tempVideoPath);
          if (!mixSuccess) throw new Error('FFmpeg video compilation failed.');

          // Upload to R2 first
          const r2Key = `videos/blog-${dateStr}-${article.id}.mp4`;
          console.log('[Blog] Uploading MP4 to R2...');
          await uploadToR2(tempVideoPath, r2Key, 'video/mp4');
          const r2VideoUrl = `${r2PublicUrl}/${r2Key}`;

          // Upload to YouTube
          const ytDesc = `${title}\n\n${article.excerpt || ''}\n\n` +
            `Baca artikel selengkapnya:\n👉 https://gracedaily.my.id/blog/${article.id}\n\n` +
            `#renunganharian #artikelkristen #alkitab #kristen #gracedaily`;
          const ytUrl = await uploadToYouTube(tempVideoPath, `${title} - ${dateIndoStr}`, ytDesc, videoImagePath);

          const successEntry = { type: 'Artikel Blog', title: article.title, ytUrl, r2Url: r2VideoUrl };

          // Share to Facebook Pages
          try {
            const fbUrl = await shareToFacebook(r2VideoUrl, `${title} - ${dateIndoStr}`, ytDesc);
            if (fbUrl) successEntry.fbUrl = fbUrl;
          } catch (fbErr) {
            console.error('[Blog/Facebook] Failed:', fbErr.message);
            errorList.push(`Blog Facebook (${article.title}): ${fbErr.message}`);
          }

          // Share to Instagram Reels
          const igCaption = `${title}\n\n${(cleanExcerpt || '').substring(0, 150)}\n\n` +
            `Baca selengkapnya di gracedaily.my.id\n\n#artikelkristen #kristen #gracedaily #alkitab`;
          try {
            const igMediaId = await shareToInstagram(r2VideoUrl, igCaption);
            if (igMediaId) successEntry.igMediaId = igMediaId;
          } catch (igErr) {
            console.error('[Blog/Instagram] Failed:', igErr.message);
            errorList.push(`Blog Instagram (${article.title}): ${igErr.message}`);
          }

          successList.push(successEntry);

          if (existsSync(tempTtsPath)) unlinkSync(tempTtsPath);
          if (blogImgDownloaded && existsSync(tempImagePath)) unlinkSync(tempImagePath);
          if (existsSync(tempVideoPath)) unlinkSync(tempVideoPath);

        } catch (articleErr) {
          console.error(`❌ Article "${article.title}" failed:`, articleErr.message);
          errorList.push(`Artikel Blog (${article.title}): ${articleErr.message}`);
        }
      }
    } else {
      console.log(`[Blog] No published articles found for ${dateStr}.`);
    }
  } catch (e) {
    console.error('❌ Blog fetch failed:', e.message);
    errorList.push(`Fetch Blog Posts: ${e.message}`);
  }

  // R2 video cleanup
  await cleanupOldVideos();

  // ── TELEGRAM REPORT ──────────────────────────────────────────────────────
  if (successList.length > 0 || errorList.length > 0) {
    let report = `🎬 <b>Laporan Video Harian Grace Daily</b>\n📅 ${dateIndoStr}\n\n`;

    if (successList.length > 0) {
      report += `✅ <b>Berhasil Dipublikasikan:</b>\n`;
      for (const item of successList) {
        report += `\n📌 <b>${item.type}</b>: "${item.title}"\n`;
        report += `  📺 <a href="${item.ytUrl}">YouTube</a>`;
        if (item.fbUrl)    report += ` | 📘 <a href="${item.fbUrl}">Facebook</a>`;
        if (item.igMediaId) report += ` | 📸 Instagram (ID: ${item.igMediaId})`;
        report += `\n  📦 <a href="${item.r2Url}">Download MP4</a>\n`;
      }
    }

    if (errorList.length > 0) {
      report += `\n⚠️ <b>Error (${errorList.length}):</b>\n`;
      errorList.forEach(err => { report += `• ${err}\n`; });
    }

    if (!fbPageId || !fbAccessToken) {
      report += `\n💡 <i>Facebook/Instagram belum dikonfigurasi. Tambahkan FACEBOOK_PAGE_ID, FACEBOOK_PAGE_ACCESS_TOKEN, INSTAGRAM_USER_ID ke GitHub Secrets.</i>`;
    }

    console.log('[Telegram] Sending report...');
    await sendTelegramMessage(report);
  } else {
    console.log('[Main] No devotions or articles found — no report sent.');
  }

  console.log('\n=========================================');
  console.log('✅ YouTube video generator finished.');
  console.log('=========================================\n');
}

main().catch(err => {
  console.error('❌ Fatal Error:', err);
  sendTelegramMessage(
    `❌ <b>Fatal Error — YouTube Video Generator</b>\n<code>${err.message}</code>`
  ).then(() => process.exit(1));
});
