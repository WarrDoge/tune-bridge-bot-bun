#!/usr/bin/env bun
/**
 * Music Link Converter Bot
 * Converts music links between Spotify, YouTube Music, and Apple Music
 * No API keys required - uses web scraping
 */

import type { Message } from "node-telegram-bot-api";
import TelegramBot from "node-telegram-bot-api";
import * as cheerio from "cheerio";

// Types & Interfaces
interface Config {
  telegramToken: string;
  debug: boolean;
  maxConcurrentFetches: number;
  maxConcurrentMessages: number;
}

interface SongInfo {
  title: string;
  artist: string;
  album?: string;
  platform: "Spotify" | "YouTube Music" | "YouTube" | "Apple Music";
  originalURL: string;
}

interface MusicLinks {
  spotify?: string;
  youtubeMusic?: string;
  appleMusic?: string;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface YouTubeCandidate {
  id: string;
  title: string;
  channel: string;
}

// Configuration & Constants
const config: Config = {
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || "",
  debug: parseBool(process.env.BOT_DEBUG, false),
  maxConcurrentFetches: 8,
  maxConcurrentMessages: 32,
};

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Regex patterns
const PATTERNS = {
  firstURL: /https?:\/\/[^\s]+/,
  spotifyTrack: /(?:^|\/)(?:intl-[a-z]{2}\/)?track\/([A-Za-z0-9]+)/,
  spotifyAlbum: /(?:^|\/)(?:intl-[a-z]{2}\/)?album\/([A-Za-z0-9]+)/,
  spotifyURI: /spotify:track:([A-Za-z0-9]+)/,
  parenBlock: /\s*[\(\[][^\)\]]*[\)\]]/g,
  feat: /(?:feat\.?|featuring)\s+[-–—·,]*[^-–—·,]+/gi,
  midDotSep: /\s*[·•]\s*/,
  dash: /\s*[-–—]\s*/,
  appleMusicSuffix:
    /\s+(?:on|в|у|na|en|sur|su|auf|no|em|di|de|a)\s+apple\s*music/gi,
  platformNames: /\b(?:apple\s*music|spotify|youtube(?:\s*music)?)\b/gi,
};

const FANCY_QUOTES: Record<string, string> = {
  "\u00AB": "", // «
  "\u00BB": "", // »
  "\u201C": "", // “
  "\u201D": "", // ”
  "\u201E": "", // „
  "\u2019": "", // ’
  "\u2018": "", // '
};

// Utility Classes
class SimpleCache<T> {
  private cache = new Map<string, CacheEntry<T>>();

  get(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  clear(): void {
    this.cache.clear();
  }
}

class Semaphore {
  private current = 0;
  private queue: (() => void)[] = [];

  constructor(private max: number) {}

  async acquire(): Promise<void> {
    if (this.current < this.max) {
      this.current++;
      return;
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  release(): void {
    this.current--;
    const next = this.queue.shift();
    if (next) {
      this.current++;
      next();
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

// Main Bot Class
class MusicBot {
  private bot: TelegramBot | null = null;
  private queryCache = new SimpleCache<string>();
  private urlCache = new SimpleCache<SongInfo>();
  private fetchSemaphore: Semaphore;
  private msgSemaphore: Semaphore;

  constructor(private config: Config, startBot: boolean = true) {
    if (startBot) {
      this.bot = new TelegramBot(config.telegramToken, { polling: true });
      this.setupHandlers();
    }
    this.fetchSemaphore = new Semaphore(config.maxConcurrentFetches);
    this.msgSemaphore = new Semaphore(config.maxConcurrentMessages);
  }

  private setupHandlers(): void {
    if (!this.bot) return;

    this.bot.on("message", (msg) => {
      this.msgSemaphore.run(() => this.handleMessage(msg)).catch((err) => {
        console.error("Error handling message:", err);
      });
    });

    console.log(`✅ Bot started as @${this.bot.options.username}`);
    console.log("🎵 Music Link Converter is running...");
    console.log("📡 No API keys required - using web scraping!");
  }

  private async handleMessage(msg: Message): Promise<void> {
    const chatId = msg.chat.id;
    const text = msg.text || "";

    // Handle commands
    if (text.startsWith("/start")) {
      await this.sendMarkdown(
        chatId,
        msg.message_id,
        "🎵 *Welcome to Music Link Converter!*\n\n" +
          "Send me a Spotify, YouTube/YouTube Music, or Apple Music link, " +
          "and I'll find it on all platforms for you.\n\n" +
          "_No API keys required_"
      );
      return;
    }

    if (text.startsWith("/help")) {
      await this.sendMarkdown(
        chatId,
        msg.message_id,
        "📖 *How to use:*\n\n" +
          "1\\. Send a music link from Spotify, YouTube/YouTube Music, or Apple Music\n" +
          "2\\. I'll search for the same song on all platforms\n" +
          "3\\. Get links for all three services\\!\n\n" +
          "*Supported formats:*\n" +
          "• Spotify: `https://open.spotify.com/track/...`\n" +
          "• YouTube Music: `https://music.youtube.com/watch?v=...`\n" +
          "• YouTube: `https://www.youtube.com/watch?v=...` or `https://youtu.be/...`\n" +
          "• Apple Music: `https://music.apple.com/...`"
      );
      return;
    }

    // Extract song info
    const info = await this.extractSongInfo(text);
    if (!info) {
      await this.sendMarkdown(
        chatId,
        msg.message_id,
        "❌ Please send a valid *music link* from Spotify, YouTube/YouTube Music, or Apple Music\\."
      );
      return;
    }

    // Find on all platforms
    const links = await this.findOnAllPlatforms(info);

    // Enrich missing artist from other platforms
    if (!info.artist) {
      if (links.appleMusic) {
        const appleInfo = await this.getAppleMusicInfo(links.appleMusic);
        if (appleInfo?.artist) info.artist = appleInfo.artist;
      }
      if (!info.artist && links.youtubeMusic) {
        const ytInfo = await this.getYouTubeInfo(links.youtubeMusic);
        if (ytInfo?.artist) info.artist = ytInfo.artist;
      }
    }

    const displayArtist = info.artist || "Unknown Artist";
    await this.sendMarkdown(
      chatId,
      msg.message_id,
      `🔍 Found: *${escapeMarkdown(info.title)}* by *${escapeMarkdown(displayArtist)}*`
    );

    // Check if we found anything
    if (!links.spotify && !links.youtubeMusic && !links.appleMusic) {
      await this.sendMarkdown(
        chatId,
        msg.message_id,
        "😕 I couldn't find matches on other platforms\\. It might be a regional or rare release\\."
      );
      return;
    }

    await this.sendLinks(chatId, msg.message_id, info, links);
  }

  private async sendMarkdown(
    chatId: number,
    replyToId: number,
    text: string
  ): Promise<void> {
    try {
      await this.bot.sendMessage(chatId, text, {
        reply_to_message_id: replyToId,
        parse_mode: "MarkdownV2",
        disable_web_page_preview: true,
      });
    } catch (err) {
      console.error("Error sending markdown message:", err);
      // Fallback to plain text
      await this.bot.sendMessage(chatId, text.replace(/[*_`\[\]()~>#+=|{}.!-]/g, ""), {
        reply_to_message_id: replyToId,
      });
    }
  }

  private async sendLinks(
    chatId: number,
    replyToId: number,
    info: SongInfo,
    links: MusicLinks
  ): Promise<void> {
    const displayArtist = escapeMarkdown(info.artist || "Unknown Artist");
    const displayTitle = escapeMarkdown(info.title);

    const text = `✅ *${displayTitle}* by *${displayArtist}*\n🎧 Pick a platform:`;

    const buttons: any[][] = [];
    const row1: any[] = [];

    if (links.spotify) {
      row1.push({ text: "Spotify", url: links.spotify });
    }
    if (links.youtubeMusic) {
      row1.push({ text: "YouTube Music", url: links.youtubeMusic });
    }
    if (links.appleMusic) {
      row1.push({ text: "Apple Music", url: links.appleMusic });
    }

    if (row1.length > 0) buttons.push(row1);

    if (info.originalURL) {
      buttons.push([
        { text: `Source: ${info.platform}`, url: info.originalURL },
      ]);
    }

    try {
      await this.bot.sendMessage(chatId, text, {
        reply_to_message_id: replyToId,
        parse_mode: "MarkdownV2",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: buttons,
        },
      });
    } catch (err) {
      console.error("Error sending links:", err);
    }
  }
  // HTTP Fetching
  private async fetch(url: string): Promise<Response> {
    return this.fetchSemaphore.run(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(url, {
            headers: {
              "User-Agent": USER_AGENT,
              "Accept-Language": "en-US,en;q=0.9,uk;q=0.8,ru;q=0.7",
              Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
            },
            signal: AbortSignal.timeout(12000),
          });

          if (response.ok) return response;

          if (response.status === 429 || response.status >= 500) {
            if (attempt < 1) {
              await sleep(150 + Math.random() * 200);
              continue;
            }
          }

          throw new Error(`HTTP ${response.status} for ${url}`);
        } catch (err) {
          if (attempt < 1) {
            await sleep(150 + Math.random() * 200);
            continue;
          }
          throw err;
        }
      }
      throw new Error(`Failed to fetch ${url} after retries`);
    });
  }
  // Platform Extraction
  private async extractSongInfo(text: string): Promise<SongInfo | null> {
    const urlMatch = text.match(PATTERNS.firstURL);
    if (!urlMatch) return null;

    let urlStr = urlMatch[0].replace(/[.,);!?\]}>\"']+$/, "");

    try {
      const url = new URL(urlStr);
      const host = url.hostname.toLowerCase();

      // Handle Spotify short links by following redirect and extracting URL
      if (host.includes("spotify.link") || host.includes("spotify.app.link")) {
        try {
          const response = await fetch(urlStr);
          const html = await response.text();
          // Extract the Spotify track URL from the HTML
          const match = html.match(/open\.spotify\.com\/track\/([A-Za-z0-9]+)/);
          if (match) {
            const trackId = match[1];
            const spotifyUrl = `https://open.spotify.com/track/${trackId}`;
            return await this.getSpotifyInfo(spotifyUrl);
          }
        } catch (err) {
          if (this.config.debug) console.error("Short link resolution error:", err);
        }
        return null; // If short link resolution failed, return null
      }

      if (host.includes("open.spotify.com")) {
        if (PATTERNS.spotifyTrack.test(url.pathname)) {
          return await this.getSpotifyInfo(urlStr);
        }
      } else if (host.includes("music.youtube.com")) {
        return await this.getYouTubeInfo(urlStr, "YouTube Music");
      } else if (host.includes("youtube.com") || host.includes("youtu.be")) {
        return await this.getYouTubeInfo(urlStr, "YouTube");
      } else if (
        host.includes("music.apple.com") ||
        host.includes("itunes.apple.com")
      ) {
        return await this.getAppleMusicInfo(urlStr);
      }
    } catch (err) {
      if (this.config.debug) console.error("URL parse error:", err);
    }

    return null;
  }
  // Spotify Info
  public async getSpotifyInfo(url: string): Promise<SongInfo | null> {
    const cached = this.urlCache.get(`info:${url}`);
    if (cached) return cached;

    try {
      // Try OEmbed API first
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`;
      const response = await this.fetch(oembedUrl);
      const data = await response.json();

      let title = (data.title || "").trim().replace(" | Spotify", "");
      let artist = (data.author_name || "").trim();
      const description = (data.description || "").trim();

      if (this.config.debug) {
        console.log("[Spotify] OEmbed response:", { title, artist, description });
      }

      // Parse description for missing fields
      if (description && (!title || !artist)) {
        const parts = description.split(PATTERNS.midDotSep);

        if (!artist && parts.length >= 2) {
          const p0 = parts[0].trim();
          const p1 = parts[1].trim();

          if (title && p0.toLowerCase() === title.toLowerCase()) {
            artist = p1;
          } else if (title && p1.toLowerCase() === title.toLowerCase()) {
            artist = p0;
          } else if (isAlbumish(p0) && !isAlbumish(p1)) {
            artist = p1;
          } else if (isAlbumish(p1) && !isAlbumish(p0)) {
            artist = p0;
          } else {
            artist = p1; // Best guess
          }
        }

        if (!title && parts.length >= 2) {
          const p0 = parts[0].trim();
          const p1 = parts[1].trim();

          if (artist && p0.toLowerCase() === artist.toLowerCase()) {
            title = p1;
          } else if (artist && p1.toLowerCase() === artist.toLowerCase()) {
            title = p0;
          } else if (!isAlbumish(p0) && isAlbumish(p1)) {
            title = p0;
          } else if (!isAlbumish(p1) && isAlbumish(p0)) {
            title = p1;
          } else {
            title = p0; // Best guess
          }
        }
      }

      // Try to parse from title if artist missing
      if (!artist && title.toLowerCase().includes(" by ")) {
        const idx = title.toLowerCase().indexOf(" by ");
        artist = title.substring(idx + 4).trim();
        title = title.substring(0, idx).trim();
      }

      // If artist is still missing, try embed page extraction
      if (!artist) {
        if (this.config.debug) {
          console.log("[Spotify] Artist missing from OEmbed, trying embed page");
        }
        const embedInfo = await this.extractFromSpotifyEmbed(url);
        if (embedInfo?.artist) {
          artist = embedInfo.artist;
          if (!title && embedInfo.title) {
            title = embedInfo.title;
          }
        }
      }

      // Fallback to scraping if parsing looks wrong
      if (
        !artist ||
        isAlbumish(artist) ||
        (looksLikeArtistList(title) && !looksLikeArtistList(artist)) ||
        title.toLowerCase() === artist.toLowerCase()
      ) {
        if (this.config.debug) {
          console.log("[Spotify] Artist missing or invalid, falling back to scrape. Artist:", artist);
        }
        const scraped = await this.fallbackSpotifyScrape(url);
        if (this.config.debug) {
          console.log("[Spotify] Scrape result:", scraped);
        }
        if (scraped?.title && scraped?.artist) {
          const result = { ...scraped };
          this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
          return result;
        }
        if (!artist && scraped?.artist) artist = scraped.artist;
        if (!title && scraped?.title) title = scraped.title;
      }

      const result: SongInfo = {
        title,
        artist,
        platform: "Spotify",
        originalURL: url,
      };

      this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
      return result;
    } catch (err) {
      if (this.config.debug) console.error("Spotify OEmbed error:", err);
      return await this.fallbackSpotifyScrape(url);
    }
  }

  private async extractFromSpotifyEmbed(url: string): Promise<SongInfo | null> {
    try {
      // Extract track ID from URL
      const match = url.match(PATTERNS.spotifyTrack);
      if (!match) return null;

      const trackId = match[1];
      const embedUrl = `https://open.spotify.com/embed/track/${trackId}`;

      const response = await this.fetch(embedUrl);
      const html = await response.text();

      // Find __NEXT_DATA__ JSON
      const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.+?)<\/script>/);
      if (!nextDataMatch) return null;

      const data = JSON.parse(nextDataMatch[1]);
      const entity = data?.props?.pageProps?.state?.data?.entity;

      if (!entity) return null;

      const title = entity.name || entity.title || "";
      const artist = entity.artists?.[0]?.name || "";

      if (this.config.debug) {
        console.log("[Spotify Embed] Extracted:", { title, artist });
      }

      if (title && artist) {
        return {
          title,
          artist,
          platform: "Spotify",
          originalURL: url,
        };
      }

      return null;
    } catch (err) {
      if (this.config.debug) console.error("Spotify embed extraction error:", err);
      return null;
    }
  }

  private async fallbackSpotifyScrape(url: string): Promise<SongInfo | null> {
    try {
      const response = await this.fetch(url);
      const html = await response.text();

      if (this.config.debug) {
        console.log("[Spotify scrape] HTML length:", html.length);
        console.log("[Spotify scrape] HTML preview:", html.substring(0, 500));
      }

      const $ = cheerio.load(html);

      const ogTitle = $("meta[property='og:title']").attr("content") || "";
      const ogDesc = $("meta[property='og:description']").attr("content") || "";

      if (this.config.debug) {
        console.log("[Spotify scrape]");
        console.log("  og:title:", ogTitle);
        console.log("  og:description:", ogDesc);
        console.log("  All meta tags:", $("meta[property^='og:']").length);
      }

      // Try robust split from og:title
      const [title, artist] = splitFromOgTitle(ogTitle, ogDesc);
      if (this.config.debug) {
        console.log("  splitFromOgTitle result:", { title, artist });
      }
      if (title && artist) {
        return {
          title,
          artist,
          platform: "Spotify",
          originalURL: url,
        };
      }

      // Fallback to simpler parsing
      let cleanTitle = ogTitle.replace(" | Spotify", "").trim();
      if (cleanTitle.toLowerCase().includes(" by ")) {
        const idx = cleanTitle.toLowerCase().indexOf(" by ");
        return {
          title: cleanTitle.substring(0, idx).trim(),
          artist: cleanTitle.substring(idx + 4).trim(),
          platform: "Spotify",
          originalURL: url,
        };
      }

      if (cleanTitle.includes(" - ")) {
        const parts = cleanTitle.split(" - ");
        return {
          title: parts[0].trim(),
          artist: parts[1].trim(),
          platform: "Spotify",
          originalURL: url,
        };
      }

      // Last resort: salvage artist from description
      if (ogDesc) {
        const parts = ogDesc.split(PATTERNS.midDotSep);
        const artistGuess = parts[0]?.trim();
        if (artistGuess) {
          return {
            title: cleanTitle,
            artist: artistGuess,
            platform: "Spotify",
            originalURL: url,
          };
        }
      }

      return null;
    } catch (err) {
      if (this.config.debug) console.error("Spotify scrape error:", err);
      return null;
    }
  }
  // YouTube Info
  public async getYouTubeInfo(
    url: string,
    platform: "YouTube" | "YouTube Music" = "YouTube Music"
  ): Promise<SongInfo | null> {
    const cached = this.urlCache.get(`info:${url}`);
    if (cached) return cached;

    try {
      // Try OEmbed first
      const oembedUrl = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`;
      const response = await this.fetch(oembedUrl);
      const data = await response.json();

      if (this.config.debug) {
        console.log(`[${platform}] OEmbed response:`, {
          title: data.title,
          author_name: data.author_name,
        });
      }

      if (data.title) {
        let artist = (data.author_name || "").replace(" - Topic", "").trim();
        artist = artist.replace(/VEVO$/i, "").replace(/Official$/i, "").trim();
        artist = artist.replace(/([a-z])([A-Z])/g, "$1 $2");

        let title = data.title.trim();

        // Remove "Artist - " prefix from title if it matches
        if (artist && title.toLowerCase().startsWith(artist.toLowerCase() + " - ")) {
          title = title.substring(artist.length + 3).trim();
        }

        if (this.config.debug) {
          console.log(`[${platform}] Extracted from OEmbed:`, { title, artist });
        }

        const result: SongInfo = {
          title,
          artist,
          platform,
          originalURL: url,
        };
        this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
        return result;
      }
    } catch (err) {
      if (this.config.debug) console.error(`[${platform}] OEmbed error:`, err);
    }

    // Fallback to scraping
    try {
      const response = await this.fetch(url);
      const html = await response.text();
      const $ = cheerio.load(html);

      // Try to find ytInitialPlayerResponse
      const scriptMatch = html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
      if (scriptMatch) {
        try {
          const data = JSON.parse(scriptMatch[1]);
          const videoDetails = data.videoDetails;
          if (videoDetails?.title) {
            let artist = (videoDetails.author || "").replace(" - Topic", "").trim();
            artist = artist.replace(/VEVO$/i, "").replace(/Official$/i, "").trim();
            artist = artist.replace(/([a-z])([A-Z])/g, "$1 $2");

            let title = videoDetails.title.trim();

            // Remove "Artist - " prefix from title if it matches
            if (artist && title.toLowerCase().startsWith(artist.toLowerCase() + " - ")) {
              title = title.substring(artist.length + 3).trim();
            }

            const result: SongInfo = {
              title,
              artist,
              platform,
              originalURL: url,
            };
            this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
            return result;
          }
        } catch (parseErr) {
          if (this.config.debug) console.error("YouTube JSON parse error:", parseErr);
        }
      }

      // Fallback to og:title
      let title = $("meta[property='og:title']").attr("content") || "";
      title = title.replace(" - YouTube Music", "").replace(" - YouTube", "");

      if (title.includes(" - ")) {
        const parts = title.split(" - ");
        const result: SongInfo = {
          title: parts[1].trim(),
          artist: parts[0].trim(),
          platform,
          originalURL: url,
        };
        this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
        return result;
      }

      if (title) {
        const result: SongInfo = {
          title: title.trim(),
          artist: "",
          platform,
          originalURL: url,
        };
        this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
        return result;
      }
    } catch (err) {
      if (this.config.debug) console.error("YouTube scrape error:", err);
    }

    return null;
  }
  // Apple Music Info
  public async getAppleMusicInfo(url: string): Promise<SongInfo | null> {
    const cached = this.urlCache.get(`info:${url}`);
    if (cached) return cached;

    try {
      const response = await this.fetch(url);
      const html = await response.text();
      const $ = cheerio.load(html);

      let title = "";
      let artist = "";

      // Try JSON-LD first
      $("script[type='application/ld+json']").each((_, el) => {
        try {
          const data = JSON.parse($(el).text());
          const items = Array.isArray(data) ? data : [data];

          for (const item of items) {
            if (
              item["@type"] === "MusicRecording" ||
              item["@type"] === "MusicAlbum" ||
              item["@type"] === "CreativeWork" ||
              item["@type"] === "MusicComposition"
            ) {
              if (item.name) title = item.name;

              // Check for byArtist at the current level
              if (item.byArtist) {
                if (typeof item.byArtist === "string") {
                  artist = item.byArtist;
                } else if (item.byArtist.name) {
                  artist = item.byArtist.name;
                } else if (Array.isArray(item.byArtist) && item.byArtist[0]?.name) {
                  artist = item.byArtist[0].name;
                }
              }

              // Check nested audio object for MusicRecording
              if (!artist && item.audio && typeof item.audio === "object") {
                const audioItem = item.audio;
                if (audioItem.byArtist) {
                  if (typeof audioItem.byArtist === "string") {
                    artist = audioItem.byArtist;
                  } else if (audioItem.byArtist.name) {
                    artist = audioItem.byArtist.name;
                  } else if (Array.isArray(audioItem.byArtist) && audioItem.byArtist[0]?.name) {
                    artist = audioItem.byArtist[0].name;
                  }
                }
                if (!title && audioItem.name) {
                  title = audioItem.name;
                }
              }

              if (title && artist) return false; // Break
            }
          }
        } catch (err) {
          // Ignore parse errors
        }
      });

      // Fallback to og:title
      if (!title) {
        title = $("meta[property='og:title']").attr("content") || "";
      }

      // Parse og:title if needed
      if (title && !artist) {
        // Remove fancy quotes first for easier parsing
        let cleanOgTitle = title;
        for (const [fancy, plain] of Object.entries(FANCY_QUOTES)) {
          cleanOgTitle = cleanOgTitle.replace(new RegExp(fancy, "g"), plain);
        }

        // Pattern 1: "Title by Artist on Apple Music"
        if (cleanOgTitle.includes(" by ") && cleanOgTitle.includes(" on Apple Music")) {
          const parts = cleanOgTitle.split(" by ");
          title = parts[0].trim();
          artist = parts[1].replace(" on Apple Music", "").trim();
        }
        // Pattern 2: "Title, Artist в Apple Music" (Ukrainian/Russian)
        else if (cleanOgTitle.includes(",") && PATTERNS.appleMusicSuffix.test(cleanOgTitle)) {
          const parts = cleanOgTitle.split(",");
          if (parts.length === 2) {
            title = parts[0].trim();
            artist = parts[1].replace(PATTERNS.appleMusicSuffix, "").trim();
          }
        }
      }

      // Clean up
      [title, artist] = cleanTitleArtist(title, artist);

      // Handle "Title by Artist" format
      if (title.includes(" by ")) {
        const byIndex = title.indexOf(" by ");
        const titlePart = title.substring(0, byIndex).trim();
        const artistPart = title.substring(byIndex + 4).trim();

        // If artist is empty or matches the artistPart, extract it from title
        if (!artist || artist.toLowerCase() === artistPart.toLowerCase()) {
          title = titlePart;
          if (!artist) {
            artist = artistPart;
          }
        }
      }

      title = title
        .replace(" - Single", "")
        .replace(" - EP", "")
        .replace(" - Album", "")
        .replace(" on Apple Music", "")
        .replace(" в Apple Music", "");

      if (!title) return null;

      const result: SongInfo = {
        title: title.trim(),
        artist: artist.trim(),
        platform: "Apple Music",
        originalURL: url,
      };

      this.urlCache.set(`info:${url}`, result, 24 * 60 * 60 * 1000);
      return result;
    } catch (err) {
      if (this.config.debug) console.error("Apple Music error:", err);
      return null;
    }
  }
  // Platform Search
  private async findOnAllPlatforms(info: SongInfo): Promise<MusicLinks> {
    const links: MusicLinks = {};

    const tasks = [
      (async () => {
        if (info.platform === "Spotify") {
          links.spotify = info.originalURL;
        } else {
          links.spotify = await this.searchSpotify(info);
        }
      })(),
      (async () => {
        if (info.platform === "YouTube Music") {
          links.youtubeMusic = info.originalURL;
        } else if (info.platform === "YouTube") {
          links.youtubeMusic = toYouTubeMusicURL(info.originalURL) || 
            (await this.searchYouTube(info));
        } else {
          links.youtubeMusic = await this.searchYouTube(info);
        }
      })(),
      (async () => {
        if (info.platform === "Apple Music") {
          links.appleMusic = info.originalURL;
        } else {
          links.appleMusic = await this.searchAppleMusic(info);
        }
      })(),
    ];

    await Promise.all(tasks);
    return links;
  }
  // Spotify Search
  private async searchSpotify(info: SongInfo): Promise<string | undefined> {
    const key = normalizeQuery(info.artist, info.title);
    const cached = this.queryCache.get(`sp:${key}`);
    if (cached) return cached;

    const query = key;

    // Try scraping Spotify search page
    const searchURL = `https://open.spotify.com/search/${encodeURIComponent(query)}`;
    try {
      const response = await this.fetch(searchURL);
      const html = await response.text();

      // Look for spotify:track: URI
      const uriMatch = html.match(PATTERNS.spotifyURI);
      if (uriMatch) {
        const url = `https://open.spotify.com/track/${uriMatch[1]}`;
        this.queryCache.set(`sp:${key}`, url, 24 * 60 * 60 * 1000);
        return url;
      }

      // Look for track links in HTML
      const trackMatch = html.match(PATTERNS.spotifyTrack);
      if (trackMatch) {
        const url = canonicalSpotifyTrack(html.substring(trackMatch.index!));
        if (url) {
          this.queryCache.set(`sp:${key}`, url, 24 * 60 * 60 * 1000);
          return url;
        }
      }
    } catch (err) {
      if (this.config.debug) console.error("Spotify search error:", err);
    }

    // DuckDuckGo fallback
    const ddgResult = await this.searchSpotifyViaDDG(info.artist, info.title);
    if (ddgResult) {
      this.queryCache.set(`sp:${key}`, ddgResult, 24 * 60 * 60 * 1000);
      return ddgResult;
    }

    return searchURL; // Return search page as fallback
  }

  private async searchSpotifyViaDDG(
    artist: string,
    title: string
  ): Promise<string | undefined> {
    const t = normalizeForMatch(title);
    const a = normalizeForMatch(artist);

    // Pass 1: Exact (quoted) search
    const parts = ["site:open.spotify.com/track"];
    if (t) parts.push(`"${t}"`);
    if (a) parts.push(`"${a}"`);

    const q = parts.join(" ");
    const ddgURL = `https://duckduckgo.com/html/?q=${encodeURIComponent(q)}`;

    try {
      const response = await this.fetch(ddgURL);
      const html = await response.text();
      const $ = cheerio.load(html);

      // Check all links
      for (const el of $("a").toArray()) {
        const href = $(el).attr("href");
        if (!href) continue;

        const resolved = resolveDDGLink(href);
        const trackURL = canonicalSpotifyTrack(resolved);
        if (trackURL) return trackURL;

        // Try album to track conversion
        if (PATTERNS.spotifyAlbum.test(resolved)) {
          const track = await this.tryAlbumToTrack(resolved);
          if (track) return track;
        }
      }
    } catch (err) {
      if (this.config.debug) console.error("DDG search error:", err);
    }

    // Pass 2: Loose search
    if (!t && !a) return undefined;

    const q2 = `site:open.spotify.com/track ${t} ${a}`.trim();
    const ddgURL2 = `https://duckduckgo.com/html/?q=${encodeURIComponent(q2)}`;

    try {
      const response = await this.fetch(ddgURL2);
      const html = await response.text();
      const $ = cheerio.load(html);

      for (const el of $("a").toArray()) {
        const href = $(el).attr("href");
        if (!href) continue;

        const resolved = resolveDDGLink(href);
        const trackURL = canonicalSpotifyTrack(resolved);
        if (trackURL) return trackURL;

        if (PATTERNS.spotifyAlbum.test(resolved)) {
          const track = await this.tryAlbumToTrack(resolved);
          if (track) return track;
        }
      }
    } catch (err) {
      if (this.config.debug) console.error("DDG loose search error:", err);
    }

    return undefined;
  }

  private async tryAlbumToTrack(albumURL: string): Promise<string | undefined> {
    try {
      const response = await this.fetch(albumURL);
      const html = await response.text();

      // Look for spotify:track: URI
      const uriMatch = html.match(PATTERNS.spotifyURI);
      if (uriMatch) {
        return `https://open.spotify.com/track/${uriMatch[1]}`;
      }

      // Look for track links
      const $ = cheerio.load(html);
      for (const el of $("a").toArray()) {
        const href = $(el).attr("href");
        if (href) {
          const track = canonicalSpotifyTrack(href);
          if (track) return track;
        }
      }
    } catch (err) {
      if (this.config.debug) console.error("Album to track error:", err);
    }

    return undefined;
  }
  // YouTube Search
  private async searchYouTube(info: SongInfo): Promise<string | undefined> {
    const key = normalizeQuery(info.artist, info.title);
    const cached = this.queryCache.get(`yt:${key}`);
    if (cached) return cached;

    const query = key;

    // Try YouTube Music search
    const ytMusicURL = `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
    const videoId = await this.searchYouTubeViaPage(ytMusicURL, info);
    if (videoId) {
      const url = `https://music.youtube.com/watch?v=${videoId}`;
      this.queryCache.set(`yt:${key}`, url, 24 * 60 * 60 * 1000);
      return url;
    }

    // Fallback to regular YouTube
    const ytURL = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    const videoId2 = await this.searchYouTubeViaPage(ytURL, info);
    if (videoId2) {
      const url = `https://music.youtube.com/watch?v=${videoId2}`;
      this.queryCache.set(`yt:${key}`, url, 24 * 60 * 60 * 1000);
      return url;
    }

    return ytMusicURL; // Return search page as fallback
  }

  private async searchYouTubeViaPage(
    searchURL: string,
    info: SongInfo
  ): Promise<string | undefined> {
    try {
      const response = await this.fetch(searchURL);
      const html = await response.text();

      // Find ytInitialData
      const match = html.match(/ytInitialData\s*=\s*(\{.+?\});/s);
      if (!match) return undefined;

      const data = JSON.parse(match[1]);
      const candidates: YouTubeCandidate[] = [];
      collectYouTubeCandidates(data, candidates);

      if (candidates.length === 0) return undefined;

      // Score candidates
      let bestScore = -999;
      let bestId = "";

      for (const candidate of candidates) {
        const score = scoreYouTubeCandidate(candidate, info.artist, info.title);
        if (score > bestScore) {
          bestScore = score;
          bestId = candidate.id;
        }
      }

      return bestId || candidates[0]?.id;
    } catch (err) {
      if (this.config.debug) console.error("YouTube search error:", err);
      return undefined;
    }
  }
  // Apple Music Search
  private async searchAppleMusic(info: SongInfo): Promise<string | undefined> {
    const key = normalizeQuery(info.artist, info.title);
    const cached = this.queryCache.get(`am:${key}`);
    if (cached) return cached;

    const query = key;
    const searchURL = `https://music.apple.com/search?term=${encodeURIComponent(query)}`;

    // Try iTunes Search API
    const country = "US"; // Could extract from original URL if needed
    const apiURL = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=10&country=${country}`;

    try {
      const response = await this.fetch(apiURL);
      const data = await response.json();

      if (data.results && data.results.length > 0) {
        const wantT = normalizeForMatch(info.title);
        const wantA = normalizeForMatch(info.artist);

        let bestScore = -999;
        let bestURL = "";

        for (const result of data.results) {
          if (!result.trackViewUrl) continue;

          const t = normalizeForMatch(result.trackName || "");
          const a = normalizeForMatch(result.artistName || "");

          let score = 0;
          if (wantT && t.includes(wantT)) score += 3;
          if (wantA && a.includes(wantA)) score += 3;

          if (score > bestScore) {
            bestScore = score;
            bestURL = result.trackViewUrl.replace(
              "itunes.apple.com",
              "music.apple.com"
            );
          }
        }

        if (bestScore >= 3 && bestURL) {
          this.queryCache.set(`am:${key}`, bestURL, 24 * 60 * 60 * 1000);
          return bestURL;
        }
      }
    } catch (err) {
      if (this.config.debug) console.error("Apple Music API error:", err);
    }

    return searchURL; // Return search page as fallback
  }
}

// Helper Functions
function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (!value) return defaultValue;
  const v = value.toLowerCase().trim();
  if (["1", "true", "yes", "y"].includes(v)) return true;
  if (["0", "false", "no", "n"].includes(v)) return false;
  return defaultValue;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeMarkdown(text: string): string {
  return text.replace(/[_*[\]()~`>#+=|{}.!-]/g, "\\$&");
}

function cleanPlatformNoise(s: string): string {
  s = s.replace(/\u00A0/g, " ");
  s = s.replace(PATTERNS.appleMusicSuffix, "");
  s = s.replace(PATTERNS.platformNames, "");
  for (const [fancy, plain] of Object.entries(FANCY_QUOTES)) {
    s = s.replace(new RegExp(fancy, "g"), plain);
  }
  return s.trim();
}

function cleanTitleArtist(t: string, a: string): [string, string] {
  return [cleanPlatformNoise(t), cleanPlatformNoise(a)];
}

function isAlbumish(s: string): boolean {
  const ls = s.toLowerCase().trim();
  if (!ls) return false;
  const hints = [
    "original soundtrack",
    "soundtrack",
    "ost",
    "score",
    "music from",
    "season ",
    " vol.",
    " volume ",
    ":",
  ];
  return hints.some((h) => ls.includes(h));
}

function looksLikeArtistList(s: string): boolean {
  const ls = s.toLowerCase().trim();
  if (!ls) return false;
  if (
    (ls.includes(",") ||
      ls.includes(" & ") ||
      ls.includes(" and ") ||
      ls.includes(" feat") ||
      ls.includes(" featuring ")) &&
    !ls.includes(":") &&
    !ls.includes("-")
  ) {
    return true;
  }
  return false;
}

function normalizeQuery(artist: string, title: string): string {
  const clean = (s: string): string => {
    s = s.replace(PATTERNS.parenBlock, "");
    s = s.replace(PATTERNS.feat, "");

    let ls = s.toLowerCase();
    ls = ls.replace(/\u00A0/g, " ");
    ls = ls.replace(PATTERNS.appleMusicSuffix, "");
    ls = ls.replace(PATTERNS.platformNames, "");

    for (const [fancy, plain] of Object.entries(FANCY_QUOTES)) {
      ls = ls.replace(new RegExp(fancy, "g"), plain);
    }

    ls = ls
      .replace(/ - single/g, "")
      .replace(/ - ep/g, "")
      .replace(/ - album/g, "")
      .replace(/ – single/g, "")
      .replace(/ – ep/g, "")
      .replace(/ remastered/g, "")
      .replace(/ - remaster/g, "")
      .replace(/ remaster/g, "")
      .replace(/ - radio edit/g, "")
      .replace(/ radio edit/g, "")
      .replace(/ official video/g, "")
      .replace(/ lyric video/g, "")
      .replace(/ lyrics/g, "");

    return ls.split(/\s+/).join(" ");
  };

  const a = clean(artist);
  const t = clean(title);
  return `${a} ${t}`.trim();
}

function normalizeForMatch(s: string): string {
  let ls = s.toLowerCase();
  ls = ls.replace(PATTERNS.parenBlock, "");
  ls = ls
    .replace(/-/g, " ")
    .replace(/—/g, " ")
    .replace(/–/g, " ")
    .replace(/·/g, " ")
    .replace(/\./g, " ")
    .replace(/,/g, " ")
    .replace(/!/g, " ")
    .replace(/\?/g, " ")
    .replace(/\//g, " ")
    .replace(/&/g, " and ")
    .replace(/'/g, " ")
    .replace(/'/g, " ");

  for (const [fancy, plain] of Object.entries(FANCY_QUOTES)) {
    ls = ls.replace(new RegExp(fancy, "g"), plain);
  }

  ls = ls.replace(PATTERNS.platformNames, "");
  return ls.split(/\s+/).join(" ").trim();
}

function splitFromOgTitle(
  ogTitle: string,
  ogDesc: string
): [string, string] {
  if (!ogTitle) return ["", ""];

  let t = ogTitle.replace(" | Spotify", "").replace(/\u00A0/g, " ").trim();

  // Case 1: "... by ..."
  if (t.toLowerCase().includes(" by ")) {
    const idx = t.toLowerCase().indexOf(" by ");
    return [t.substring(0, idx).trim(), t.substring(idx + 4).trim()];
  }

  // Case 2: Dash variants
  const parts = t.split(PATTERNS.dash);
  if (parts.length !== 2) return ["", ""];

  const left = parts[0].trim();
  const right = parts[1].trim();

  // Derive hint from description
  let hintArtist = "";
  if (ogDesc) {
    const descParts = ogDesc.replace(/\u00A0/g, " ").split(PATTERNS.midDotSep);
    if (descParts.length >= 1) {
      hintArtist = descParts[0].trim();
    }
  }

  const ln = normalizeForMatch(left);
  const rn = normalizeForMatch(right);
  const an = normalizeForMatch(hintArtist);

  // Match hint
  if (an) {
    if (ln === an) return [right, left]; // Artist — Title
    if (rn === an) return [left, right]; // Title — Artist
  }

  // Heuristic
  if (looksLikeArtistList(right)) return [left, right];
  if (looksLikeArtistList(left)) return [right, left];

  // Default: Title — Artist
  return [left, right];
}

function canonicalSpotifyTrack(url: string): string {
  const match = url.match(PATTERNS.spotifyTrack);
  if (match) return `https://open.spotify.com/track/${match[1]}`;
  return "";
}

function resolveDDGLink(href: string): string {
  if (!href) return "";

  let u = href;
  if (u.startsWith("//")) u = "https:" + u;
  else if (u.startsWith("/") && !u.startsWith("/track/"))
    u = "https://duckduckgo.com" + u;

  try {
    const url = new URL(u);
    if (url.hostname.includes("duckduckgo.com") && url.pathname.startsWith("/l/")) {
      const uddg = url.searchParams.get("uddg");
      if (uddg) return decodeURIComponent(uddg);
    }
  } catch {}

  return u;
}

function youtubeVideoIDFromURL(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.hostname === "youtu.be") {
      return url.pathname.substring(1);
    }
    return url.searchParams.get("v") || "";
  } catch {
    return "";
  }
}

function toYouTubeMusicURL(raw: string): string {
  const id = youtubeVideoIDFromURL(raw);
  return id ? `https://music.youtube.com/watch?v=${id}` : "";
}

function collectYouTubeCandidates(
  v: any,
  out: YouTubeCandidate[]
): void {
  if (typeof v !== "object" || v === null) return;

  if (Array.isArray(v)) {
    for (const item of v) {
      collectYouTubeCandidates(item, out);
    }
    return;
  }

  let id = "";
  let title = "";
  let channel = "";

  if (v.videoId) id = v.videoId;

  if (v.title?.runs?.[0]?.text) {
    title = v.title.runs[0].text;
  } else if (v.title?.simpleText) {
    title = v.title.simpleText;
  }

  if (v.longBylineText?.runs?.[0]?.text) {
    channel = v.longBylineText.runs[0].text;
  } else if (v.ownerText?.runs?.[0]?.text) {
    channel = v.ownerText.runs[0].text;
  }

  if (id) {
    out.push({ id, title, channel });
  }

  for (const key in v) {
    collectYouTubeCandidates(v[key], out);
  }
}

function scoreYouTubeCandidate(
  c: YouTubeCandidate,
  wantArtist: string,
  wantTitle: string
): number {
  let score = 0;
  const na = normalizeForMatch(wantArtist);
  const nt = normalizeForMatch(wantTitle);
  const ct = normalizeForMatch(c.title);
  const cc = normalizeForMatch(c.channel);

  if (ct.includes(nt)) score += 4;
  if (ct.includes(na)) score += 3;
  if (cc.includes(na)) score += 2;
  if (cc.endsWith(" - topic")) score += 2;

  const bad = [
    "cover",
    "lyrics",
    "lyric",
    "live",
    "karaoke",
    "sped up",
    "speed up",
    "nightcore",
    "8d",
    "slowed",
  ];
  for (const b of bad) {
    if (ct.includes(b)) score -= 2;
  }

  if (ct.includes("remix") && !nt.includes("remix")) score -= 1;

  return score;
}

// Entry Point
async function main() {
  if (!config.telegramToken) {
    console.error("❌ TELEGRAM_BOT_TOKEN environment variable is required");
    process.exit(1);
  }

  const bot = new MusicBot(config);
  console.log("✨ Bot initialized successfully!");

  // Graceful shutdown
  process.on("SIGINT", () => {
    console.log("\n👋 Shutting down gracefully...");
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    console.log("\n👋 Shutting down gracefully...");
    process.exit(0);
  });
}

// Only run main if not in test mode
if (import.meta.main) {
  main().catch((err) => {
    console.error("❌ Fatal error:", err);
    process.exit(1);
  });
}

// Export for testing
export { MusicBot, type SongInfo, type MusicLinks };
