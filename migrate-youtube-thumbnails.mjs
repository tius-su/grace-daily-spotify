import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { google } from 'googleapis';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import zlib from 'zlib';
import { Readable } from 'stream';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '../.env.local') });

const DRY_RUN = process.argv.includes('--dry-run');
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg ? parseInt(limitArg.split('=')[1], 10) : Infinity;

const oauth2 = new google.auth.OAuth2(
  process.env.YOUTUBE_CLIENT_ID,
  process.env.YOUTUBE_CLIENT_SECRET,
  'http://localhost'
);
oauth2.setCredentials({ refresh_token: process.env.YOUTUBE_REFRESH_TOKEN });
const youtube = google.youtube({ version: 'v3', auth: oauth2 });

const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

async function getR2Json(key) {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
    let buf = Buffer.from(await res.Body.transformToByteArray());
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function toJakartaDateStr(isoOrDate) {
  if (!isoOrDate) return null;
  const d = new Date(isoOrDate);
  if (isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

async function prepareBannerJpegBuffer(rawUrl, fallbackR2Key) {
  const candidates = [];
  if (rawUrl && !/\/api\/admin\/generate-image|\/hero\/|logo\.png|cover\.(jpg|png)|Grace-Daily\.jpg/i.test(rawUrl)) {
    candidates.push(rawUrl);
  }
  if (fallbackR2Key) {
    candidates.push(`https://www.gracedaily.my.id/api/media/public?key=${encodeURIComponent(fallbackR2Key)}&aspect=1:1`);
  }

  for (const candidate of candidates) {
    try {
      let url = candidate.startsWith('/') ? `https://www.gracedaily.my.id${candidate}` : candidate;
      if (url.includes('/api/media/public')) {
        const u = new URL(url);
        u.searchParams.delete('t');
        u.searchParams.set('aspect', '1:1');
        url = u.toString();
      }
      const res = await fetch(url);
      if (!res.ok) continue;
      let buf = Buffer.from(await res.arrayBuffer());
      const head = buf.subarray(0, 200).toString('utf8').trimStart();
      if (head.startsWith('<svg') || head.startsWith('<?xml')) {
        const m = buf.toString('utf8').match(/data:image\/[a-zA-Z0-9+.-]+;base64,([A-Za-z0-9+/=]+)/);
        if (!m) continue;
        buf = Buffer.from(m[1], 'base64');
      }
      return await sharp(buf).resize(1280, 720, { fit: 'cover', position: 'center' }).jpeg({ quality: 90 }).toBuffer();
    } catch {}
  }
  return null;
}

async function main() {
  console.log(`🎬 YouTube Thumbnail Migration (${DRY_RUN ? 'DRY RUN' : 'LIVE'})`);

  const ch = await youtube.channels.list({ part: 'snippet,contentDetails', mine: true });
  const uploadsId = ch.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploadsId) {
    throw new Error('Could not find channel uploads playlist.');
  }

  const articlesIndex = (await getR2Json('articles/index.json')) || [];
  const videos = [];
  let pageToken;
  do {
    const res = await youtube.playlistItems.list({
      part: 'snippet,contentDetails',
      playlistId: uploadsId,
      maxResults: 50,
      pageToken,
    });
    videos.push(...(res.data.items || []));
    pageToken = res.data.nextPageToken;
  } while (pageToken && videos.length < LIMIT);

  console.log(`Found ${videos.length} video(s) on channel.`);
  let updated = 0;
  let skipped = 0;

  for (const item of videos.slice(0, LIMIT)) {
    const videoId = item.contentDetails?.videoId;
    const title = item.snippet?.title || '';
    const dateStr = toJakartaDateStr(item.snippet?.publishedAt);
    if (!videoId || !dateStr) {
      skipped++;
      continue;
    }

    const isDevotion = /renungan|devotion/i.test(title);
    let bannerUrl = null;
    let fallbackKey = null;

    if (isDevotion) {
      const dev = await getR2Json(`devotions/golden-${dateStr}-05.json`);
      bannerUrl = dev?.bannerUrl || dev?.imageUrl;
      fallbackKey = `daily-banners/golden-${dateStr}-05.webp`;
    } else {
      const art = articlesIndex.find((a) => toJakartaDateStr(a.createdAt || a.publishedAt) === dateStr);
      if (art) {
        bannerUrl = art.bannerUrl || art.imageUrl;
        fallbackKey = `blog-banners/${art.id}.webp`;
      }
    }

    const jpegBuf = await prepareBannerJpegBuffer(bannerUrl, fallbackKey);
    if (!jpegBuf) {
      console.log(`⏭️  [${videoId}] "${title}" (${dateStr}) — no real banner found`);
      skipped++;
      continue;
    }

    if (DRY_RUN) {
      console.log(`🔍 [DRY RUN] [${videoId}] "${title}" -> would update thumbnail (${jpegBuf.length} bytes)`);
      updated++;
    } else {
      await youtube.thumbnails.set({
        videoId,
        media: { mimeType: 'image/jpeg', body: Readable.from(jpegBuf) },
      });
      console.log(`✅ [${videoId}] "${title}" -> thumbnail updated!`);
      updated++;
      await new Promise((r) => setTimeout(r, 800));
    }
  }

  console.log(`\nDone. Updated: ${updated}, Skipped: ${skipped}`);
}

main().catch((err) => {
  console.error('❌ Migration error:', err.response?.data || err.message);
  process.exit(1);
});
