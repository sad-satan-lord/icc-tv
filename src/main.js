import { Actor } from "apify";
import { chromium } from "playwright";

const STORE_NAME = "bcci-highlights";
const PAGES = 2;
const MAX_PER_SOURCE = 40; // No Cloudflare 50-subrequest limit on Apify
const MAX_ITEMS = 500;
const RESOLVE_CONCURRENCY = 8;
const THUMB_BASE = "https://video-images-cdn.staylive.tv";

const SOURCES = [
  {
    group: "Domestic",
    key: "domestic",
    url: "https://www.bcci.tv/videos?category=highlights&tags=domestic,men",
  },
  {
    group: "International",
    key: "international",
    url: "https://www.bcci.tv/videos?category=highlights&tags=international,men",
  },
];

const IGNORED_SLUGS = new Set([
  "international", "domestic", "all-years", "all-videos", "highlights",
  "interviews", "press-conferences", "features", "latest", "men", "women",
  "videos", "strictly-necessary", "performance", "functional", "analytics",
  "marketing", "targeting",
]);

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.bcci.tv/videos",
};

function decodeEntities(str) {
  return (str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function unescapeNext(str) {
  return (str || "")
    .replace(/\\\\"/g, '"')
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002f/gi, "/")
    .replace(/\\u003d/gi, "=");
}

function titleFromSlug(slug) {
  const base = (slug || "")
    .replace(/-[a-z0-9]{5,8}$/i, "")
    .replace(/^s-/, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!base) return "BCCI Video";
  return base.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function toSeconds(d) {
  if (!d) return -1;
  const parts = String(d).split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n))) return -1;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return -1;
}

function findM3u8(text) {
  if (!text) return "";
  const clean = unescapeNext(text);
  const m = clean.match(/https?:\/\/[^\s"'<>\\]+?\.m3u8(?:\?[^\s"'<>\\]*)?/i);
  return m ? decodeEntities(m[0]) : "";
}

function extractStayliveId(text) {
  if (!text) return "";
  const m = text.match(/video-images-cdn\.staylive\.tv\/([a-zA-Z0-9_-]{6,})/i);
  return m ? m[1] : "";
}

function isVideoSlug(slug) {
  if (!slug || slug.length < 8) return false;
  if (IGNORED_SLUGS.has(slug.toLowerCase())) return false;
  if (/^\d{4}$/.test(slug)) return false;
  return true;
}

function groupLabel(title, slug) {
  const hay = (title || "") + " " + (slug || "");
  const yearMatch = hay.match(/\b(20\d{2})\b/);
  const year = yearMatch ? yearMatch[1] : "";
  let base = (title || "").split(",")[0].split(":")[0].trim();
  if (!base || base.length < 3) base = titleFromSlug(slug);
  base = base.replace(/\s+/g, " ").trim();
  if (year && !base.includes(year)) base = `${base} ${year}`;
  return base || "BCCI";
}

async function renderSlugs(browser, url) {
  const context = await browser.newContext({
    userAgent: BROWSER_HEADERS["User-Agent"],
  });
  const page = await context.newPage();

  // Block heavy assets to keep runs fast and save Compute Units
  await page.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (["image", "font", "media", "stylesheet"].includes(type)) {
      return route.abort();
    }
    return route.continue();
  });

  try {
    await page.goto(url, { waitUntil: "networkidle", timeout: 45000 });
    const html = await page.content();
    const raw = [...html.matchAll(/\/videos\/([a-zA-Z0-9_-]{8,})/g)].map((m) => m[1]);
    return { slugs: [...new Set(raw)].filter(isVideoSlug), error: "" };
  } catch (e) {
    return { slugs: [], error: String(e) };
  } finally {
    await context.close();
  }
}

async function fetchVideoDetails(slug) {
  const out = { slug, title: "", logo: "", duration: "", externalId: "", m3u8: "" };
  try {
    const res = await fetch(`https://www.bcci.tv/videos/${encodeURIComponent(slug)}`, {
      headers: BROWSER_HEADERS,
    });
    if (!res.ok) return out;
    const html = await res.text();
    const text = unescapeNext(html);
    out.m3u8 = findM3u8(html);
    const t = text.match(/"video_title":"([^"]{3,300})"/);
    out.title = t ? decodeEntities(t[1]) : titleFromSlug(slug);
    const d = text.match(/duration":"(\d{1,2}:\d{2}(?::\d{2})?)"/);
    out.duration = d ? d[1] : "";
    const e = text.match(/"externalId":(\d+)/);
    out.externalId = e ? e[1] : "";
    const thumb = text.match(/"thumbnailUrl":"([^"]+)"/);
    const sid = extractStayliveId(text);
    out.logo =
      (thumb ? decodeEntities(thumb[1]) : "") ||
      (sid ? `${THUMB_BASE}/${sid}/thumbnail.jpg` : "");
  } catch {}
  return out;
}

await Actor.main(async () => {
  const browser = await chromium.launch({ headless: true });
  const diagnostics = { updatedAt: new Date().toISOString(), sources: [], unique: 0 };
  const merged = new Map();

  try {
    for (const src of SOURCES) {
      const r = await renderSlugs(browser, `${src.url}&page=${PAGES}`);
      const wanted = r.slugs.slice(0, MAX_PER_SOURCE);
      let resolvedCount = 0;

      for (let i = 0; i < wanted.length; i += RESOLVE_CONCURRENCY) {
        const batch = wanted.slice(i, i + RESOLVE_CONCURRENCY);
        const done = await Promise.all(
          batch.map(async (slug) => ({
            ...(await fetchVideoDetails(slug)),
            sourceGroup: src.group,
          }))
        );

        for (const item of done) {
          if (item.m3u8) {
            item.group = groupLabel(item.title, item.slug);
            resolvedCount++;
            if (!merged.has(item.slug)) merged.set(item.slug, item);
          }
        }
      }

      diagnostics.sources.push({
        group: src.group,
        slugs: r.slugs.length,
        items: resolvedCount,
        error: r.error,
      });
    }
  } finally {
    await browser.close();
  }

  const items = [...merged.values()].slice(0, MAX_ITEMS);
  diagnostics.unique = items.length;

  const byGroup = {};
  for (const item of items) byGroup[item.group] = (byGroup[item.group] || 0) + 1;
  diagnostics.byGroup = byGroup;

  let m3u = "#EXTM3U\n";
  for (const item of items) {
    const safeGroup = item.group.replace(/["\r\n]+/g, "").trim();
    const safeTitle = item.title.replace(/[\r\n]+/g, " ").trim();
    m3u += `#EXTINF:${toSeconds(item.duration)} tvg-id="${item.externalId}" tvg-logo="${item.logo}" group-title="${safeGroup}",${safeTitle}\n`;
    m3u += `${item.m3u8}\n`;
  }

  // Named store persists indefinitely and overwrites in place on each scheduled run
  const store = await Actor.openKeyValueStore(STORE_NAME);
  await store.setValue("highlight.m3u", m3u, { contentType: "audio/x-mpegurl; charset=utf-8" });
  await store.setValue("highlights.json", {
    totalItems: items.length,
    byGroup,
    diagnostics,
    sample: items.slice(0, 5).map((i) => ({
      title: i.title,
      group: i.group,
      duration: i.duration,
    })),
  });

  // Generate permanent pre-signed public URLs (no API token needed in your player)
  const storeClient = Actor.apifyClient.keyValueStore(store.id);
  const m3uUrl = await storeClient.getRecordPublicUrl("highlight.m3u");
  const jsonUrl = await storeClient.getRecordPublicUrl("highlights.json");

  console.log(`Saved ${items.length} videos.`);
  console.log(`Permanent M3U URL:  ${m3uUrl}`);
  console.log(`Diagnostics URL:    ${jsonUrl}`);
});
