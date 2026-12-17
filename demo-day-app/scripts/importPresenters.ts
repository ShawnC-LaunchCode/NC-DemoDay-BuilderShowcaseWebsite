import * as dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { google, drive_v3 } from 'googleapis';
import { getAuthClient } from './auth';
import { z } from 'zod';
import sharp from 'sharp';
import heicConvert from 'heic-convert';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env.local') });

const SHEET_ID = process.env.GOOGLE_SHEET_ID;

// Define Zod Schema based on our data model
const presenterSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  email: z.string().optional(),
  bio: z.string(),
  headshot: z.string(),
  proudestAccomplishment: z.string(),
  lessonLearned: z.string(),
  project: z.object({
    name: z.string(),
    tagline: z.string(),
    category: z.string(),
    targetAudience: z.string(),
    problem: z.string(),
    keyFeatures: z.array(z.string()),
    biggestChallenge: z.string(),
    futurePlans: z.string().optional(),
    techStack: z.array(z.string()),
    aiUsage: z.array(z.string()),
    liveUrl: z.string(),
    repositoryUrl: z.string(),
    requiresLogin: z.boolean(),
    demoCredentials: z.object({ username: z.string(), password: z.string() }).optional(),
    screenshots: z.object({
      desktop: z.string(),
      mobile: z.string(),
    }),
    videoUrl: z.string().optional(),
  }),
  links: z.object({
    github: z.string(),
    linkedin: z.string().optional(),
    portfolio: z.string().optional(),
  }),
  publishing: z.object({
    approved: z.boolean(),
    displayOrder: z.number(),
    permissions: z.array(z.string()),
  }),
});

// The form's checkbox choices for "How did AI assist you during development?"
const AI_USAGE_OPTIONS = ['Planning', 'UI Design', 'Architecture', 'Code Generation', 'Debugging', 'Documentation', 'Learning Concepts', 'Testing', 'Refactoring'];

// Checked choices come first; anything after them is the learner's "Other" text,
// which may contain its own commas, so keep it as one entry.
function parseAiUsage(value: string | undefined) {
  const parts = parseList(value);
  const firstOther = parts.findIndex((p) => !AI_USAGE_OPTIONS.includes(p));
  if (firstOther === -1) return parts;
  return [...parts.slice(0, firstOther), parts.slice(firstOther).join(', ')];
}

// Parse the demo login answer. Learners write it many ways:
//   "demo - pass123", "username: demo-marcus password: marcuspass",
//   "Email: demo@anchor.test\nPassword: Anchor-2ecs-pg76-6mzq"
function parseCredentials(value: string) {
  const labeled = value.match(/^([\s\S]*?)\bpass(?:word)?\s*[:=]\s*([\s\S]+)$/i);
  if (labeled) {
    const username = labeled[1].replace(/^\s*(user(?:name)?|e-?mail|login)\s*[:=]\s*/i, '').replace(/[\s,;/|-]+$/, '').trim();
    const password = labeled[2].trim();
    if (username && password) return { username, password };
  }
  // Unlabeled: split on line breaks or a spaced separator first so hyphens inside values survive.
  // Drop any line that is just a link to the app. Failing those, a tab or a run of spaces
  // ("nextChapter    classOF2026!") separates the two.
  const spaced = value.trim().split(/\s+[-/|]\s+|\n|\t|\s{2,}/).map((s) => s.trim()).filter((s) => s && !/^https?:\/\//i.test(s));
  const parts = spaced.length >= 2 ? spaced : value.split('-');
  if (parts.length < 2) return undefined;
  // Labels typed without a colon: "username nextChapter - password classOF2026!"
  return {
    username: parts[0].replace(/^(user(?:name)?|e-?mail|login)\s*[:=]?\s+/i, '').trim(),
    password: parts.slice(1).join('-').trim().replace(/^pass(?:word)?\s*[:=]?\s+/i, '').trim(),
  };
}

// Learners often paste links without the scheme ("www.linkedin.com/in/...", "name.dev"),
// which the browser would treat as a page on this site. Add https:// when missing.
function normalizeUrl(value: string | undefined) {
  const v = (value || '').trim();
  if (!v || /^(https?:|mailto:)/i.test(v) || v.startsWith('/')) return v;
  return /^[\w-]+(\.[\w-]+)+(\/|$)/.test(v) ? `https://${v}` : v;
}

// Split a comma-separated checkbox answer, dropping blanks and stray trailing periods ("Prettier." -> "Prettier")
function parseList(value: string | undefined) {
  return (value || '')
    .split(',')
    .map((s) => s.trim().replace(/\.+$/, '').trim())
    .filter(Boolean);
}

function generateSlug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
}

function extractDriveId(url: string) {
  const match = url.match(/id=([a-zA-Z0-9_-]+)/) || url.match(/d\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function isPublicImageUrl(url: string) {
  return typeof url === 'string' && /^(https?:\/\/).+\.(png|jpe?g|webp|avif|gif|svg)$/i.test(url.trim());
}

// HEIC/HEIF files carry an ISO-BMFF "ftyp" box whose brand names the format
function isHeic(buf: Buffer): boolean {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return false;
  return ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(buf.toString('ascii', 8, 12));
}

async function downloadAndOptimizeImage(drive: drive_v3.Drive, fileId: string, destPath: string, accessToken: string, isHeadshot = false) {
  try {
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
      headers: {
        'Authorization': `Bearer ${accessToken}`
      }
    });

    if (!res.ok) {
      const text = await res.text();
      console.error(`Google Drive API error (${res.status}): ${text.slice(0, 300)}`);
      return false;
    }

    const buffer = await res.arrayBuffer();
    let nodeBuffer = Buffer.from(buffer);

    // iPhone photos arrive as HEIC, which sharp's prebuilt binaries can't decode
    if (isHeic(nodeBuffer)) {
      nodeBuffer = Buffer.from(await heicConvert({ buffer: nodeBuffer, format: 'JPEG', quality: 0.92 }));
    }

    // Headshots show in a circle cropped to the photo's center. A very tall photo (often a
    // still from a vertical video) would lose the top of the head, so trim any letterbox
    // bars and keep the top 4:5 of it, where the face is.
    if (isHeadshot) {
      const upright = await sharp(nodeBuffer).rotate().toBuffer({ resolveWithObject: true });
      if (upright.info.height > upright.info.width * 1.6) {
        const trimmed = await sharp(upright.data).trim({ threshold: 20 }).toBuffer({ resolveWithObject: true });
        const { width, height } = trimmed.info;
        nodeBuffer = await sharp(trimmed.data)
          .extract({ left: 0, top: 0, width, height: Math.min(height, Math.round(width * 1.25)) })
          .toBuffer();
      }
    }

    // Optimize with sharp
    await sharp(nodeBuffer)
      .rotate()
      .resize({ width: 800, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(destPath);
      
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n').pop() : String(error);
    console.error(`Failed to download/optimize image ${fileId}: ${reason}`);
    // Keep the image from a previous import rather than dropping it over a network blip
    if (await fs.stat(destPath).then(() => true, () => false)) {
      console.error(`  Keeping the previously imported ${path.basename(destPath)}`);
      return true;
    }
    return false;
  }
}

async function main() {
  console.log('Starting Presenter Import...');
  
  if (!SHEET_ID) {
    console.error('Error: GOOGLE_SHEET_ID is missing in .env.local');
    process.exit(1);
  }

  const authClient = await getAuthClient();
  const token = await authClient.getAccessToken();
  const sheets = google.sheets({ version: 'v4' });
  const drive = google.drive({ version: 'v3' });

  console.log('Fetching Google Sheet...');
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: 'Form Responses 1',
    access_token: token.token as string
  });

  const rows = response.data.values;
  if (!rows || rows.length <= 1) {
    console.log('No data rows found.');
    return;
  }

  const headers = rows[0] || [];
  const findColumn = (pattern: RegExp, fallback: number) => {
    const idx = headers.findIndex((h: string) => pattern.test(String(h).trim()));
    return idx >= 0 ? idx : fallback;
  };

  // Optional 90-120s walkthrough video link (picked up automatically once the form has a "video" question)
  const videoHeaderIndex = findColumn(/video/i, -1);
  const bookingHeaderIndex = findColumn(/booking|calendly|booking link|booking_url|bookingurl/i, -1);
  const heroGraphicHeaderIndex = findColumn(/hero.*graphic|hero.*image|hero graphic|hero image/i, 28);
  const desktopOriginalHeaderIndex = findColumn(/desktop.*screenshot|desktop screenshot|desktop/i, 29);
  const mobileOriginalHeaderIndex = findColumn(/mobile.*screenshot|mobile screenshot|mobile/i, 30);
  const desktopReplacementHeaderIndex = findColumn(/replacement.*desktop|desktop.*replacement|replacement desktop/i, -1);
  const mobileReplacementHeaderIndex = findColumn(/replacement.*mobile|mobile.*replacement|replacement mobile/i, -1);

  const presenters = [];
  
  // Ensure public directory exists
  const publicDir = path.join(process.cwd(), 'public', 'presenters');
  await fs.mkdir(publicDir, { recursive: true });

  // A builder who resubmits the form instead of editing gets a second row. Keep their newest
  // submission (by form timestamp), placed where their first row sits in the sheet's order.
  const submittedAt = (r: unknown[], index: number) => {
    const t = Date.parse(String(r[0] ?? ''));
    return Number.isNaN(t) ? index : t;
  };
  const chosenRow = new Map<string, number>();
  const slugOrder: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const name = String(rows[i][2] ?? '').trim();
    if (!name) continue;
    const slug = generateSlug(name);
    const current = chosenRow.get(slug);
    if (current === undefined) {
      slugOrder.push(slug);
      chosenRow.set(slug, i);
    } else {
      console.warn(`Duplicate submission for ${name} (sheet rows ${current + 1} and ${i + 1}); using the newest`);
      if (submittedAt(rows[i], i) >= submittedAt(rows[current], current)) chosenRow.set(slug, i);
    }
  }

  for (const i of slugOrder.map((s) => chosenRow.get(s)!)) {
    // Trim stray whitespace from every answer (e.g. a pasted URL with a leading space)
    const row: string[] = rows[i].map((cell) => (typeof cell === 'string' ? cell.trim() : String(cell ?? '')));

    // Map columns based on the discovered headers
    const name = row[2] || '';
    const slug = generateSlug(name);
    
    if (!name) continue; // skip empty rows

    console.log(`Processing presenter: ${name}`);

    // Create presenter directory for assets
    const presenterDir = path.join(publicDir, slug);
    await fs.mkdir(presenterDir, { recursive: true });

    // Handle Headshot download
    let headshotPath = '';
    const headshotUrl = row[4];
    if (headshotUrl) {
      const driveId = extractDriveId(headshotUrl);
      if (driveId && token.token) {
        const dest = path.join(presenterDir, 'headshot.webp');
        const success = await downloadAndOptimizeImage(drive, driveId, dest, token.token, true);
        if (success) {
          headshotPath = `/presenters/${slug}/headshot.webp`;
        }
      }
    }

    // Handle Hero Graphic download
    let heroGraphicPath = '';
    const heroGraphicUrl = row[heroGraphicHeaderIndex];
    if (heroGraphicUrl) {
      const driveId = extractDriveId(heroGraphicUrl);
      if (driveId && token.token) {
        const dest = path.join(presenterDir, 'hero-graphic.webp');
        const success = await downloadAndOptimizeImage(drive, driveId, dest, token.token);
        if (success) {
          heroGraphicPath = `/presenters/${slug}/hero-graphic.webp`;
        }
      }
    }

    // Determine desktop screenshot source: replacement URL wins over the original Drive upload.
    let desktopPath = '';
    const desktopReplacementUrl = desktopReplacementHeaderIndex >= 0 ? (row[desktopReplacementHeaderIndex] || '') : '';
    const desktopOriginalUrl = row[desktopOriginalHeaderIndex];
    if (desktopReplacementUrl && isPublicImageUrl(desktopReplacementUrl)) {
      desktopPath = desktopReplacementUrl.trim();
    } else if (desktopOriginalUrl) {
      const driveId = extractDriveId(desktopOriginalUrl);
      if (driveId && token.token) {
        const dest = path.join(presenterDir, 'desktop.webp');
        const success = await downloadAndOptimizeImage(drive, driveId, dest, token.token);
        if (success) {
          desktopPath = `/presenters/${slug}/desktop.webp`;
        }
      }
    }

    // Determine mobile screenshot source: replacement URL wins over the original Drive upload.
    let mobilePath = '';
    const mobileReplacementUrl = mobileReplacementHeaderIndex >= 0 ? (row[mobileReplacementHeaderIndex] || '') : '';
    const mobileOriginalUrl = row[mobileOriginalHeaderIndex];
    if (mobileReplacementUrl && isPublicImageUrl(mobileReplacementUrl)) {
      mobilePath = mobileReplacementUrl.trim();
    } else if (mobileOriginalUrl) {
      const driveId = extractDriveId(mobileOriginalUrl);
      if (driveId && token.token) {
        const dest = path.join(presenterDir, 'mobile.webp');
        const success = await downloadAndOptimizeImage(drive, driveId, dest, token.token);
        if (success) {
          mobilePath = `/presenters/${slug}/mobile.webp`;
        }
      }
    }

    // Some builders upload their headshot into the screenshot slots too; show placeholders instead
    if (headshotPath) {
      const headshotBytes = await fs.readFile(path.join(presenterDir, 'headshot.webp'));
      for (const shot of ['desktop', 'mobile'] as const) {
        const shotPath = shot === 'desktop' ? desktopPath : mobilePath;
        if (shotPath !== `/presenters/${slug}/${shot}.webp`) continue;
        const shotFile = path.join(presenterDir, `${shot}.webp`);
        if (headshotBytes.equals(await fs.readFile(shotFile))) {
          console.warn(`  ${shot} screenshot is the same image as the headshot; skipping it`);
          await fs.rm(shotFile);
          if (shot === 'desktop') desktopPath = ''; else mobilePath = '';
        }
      }
    }

    // Parse features (combining the 3 columns)
    // Drop numbering learners type themselves ("1. ", "2) ") since the page numbers features
    const keyFeatures = [row[11], row[12], row[13]].filter(Boolean).map((f) => f.replace(/^\s*\d+\s*[.)]\s*/, ''));

    // Capture optional booking link if the form includes that column
    const bookingLink = bookingHeaderIndex >= 0 ? (row[bookingHeaderIndex] || '') : '';

    // Parse credentials if needed
    const requiresLogin = row[21] && row[21].toLowerCase().includes('yes');
    let demoCredentials = undefined;
    if (requiresLogin && row[22]) {
      demoCredentials = parseCredentials(row[22]);
    }

    const rawPresenter = {
      id: slug,
      slug,
      name,
      bio: row[5] || '',
      headshot: headshotPath,
      project: {
        name: row[6] || '',
        tagline: row[7] || '',
        category: row[8] || '',
        targetAudience: row[9] || '',
        // Drop the question itself when a learner pasted it in as the first line
        problem: (row[10] || '').replace(/^what problem does (?:it|your project) solve\??\s*\n/i, '').trim(),
        keyFeatures,
        biggestChallenge: row[14] || '',
        futurePlans: row[15] || '',
        techStack: parseList((row[18] || '').replace(/;/g, ',')),
        aiUsage: parseAiUsage(row[16]),
        liveUrl: normalizeUrl(row[23]),
        repositoryUrl: normalizeUrl(row[24]),
        requiresLogin: !!requiresLogin,
        demoCredentials,
        screenshots: {
          desktop: desktopPath,
          mobile: mobilePath,
        },
        heroGraphic: heroGraphicPath || undefined,
        bookingLink: bookingLink || undefined,
        videoUrl: normalizeUrl(videoHeaderIndex >= 0 ? row[videoHeaderIndex] : '') || undefined,
      },
      proudestAccomplishment: row[19] || '',
      lessonLearned: row[20] || '',
      links: {
        github: normalizeUrl(row[25]),
        linkedin: normalizeUrl(row[26]),
        portfolio: normalizeUrl(row[27]),
      },
      publishing: {
        approved: true,
        displayOrder: 0,
        permissions: [],
      }
    };

    try {
      const validated = presenterSchema.parse(rawPresenter);
      presenters.push(validated);
    } catch (err) {
      console.error(`Validation failed for ${name}:`, err);
    }
  }

  // Write JSON output
  const dataDir = path.join(process.cwd(), 'src', 'data');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(
    path.join(dataDir, 'presenters.json'),
    JSON.stringify(presenters, null, 2)
  );

  console.log(`\nImport complete! Processed ${presenters.length} presenters.`);
  console.log(`Data saved to src/data/presenters.json`);
}

main().catch(console.error);
