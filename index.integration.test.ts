import { describe, test, expect, beforeAll } from "bun:test";
import { MusicBot, type SongInfo } from "./index.ts";

/**
 * Integration tests for Music Link Converter Bot
 * These tests make REAL HTTP requests to music platforms
 *
 * Test song: "bad guy" by Billie Eilish
 */

const TEST_SONG = {
  title: "bad guy",
  artist: "Billie Eilish",
  spotify: "https://open.spotify.com/track/2Fxmhks0bxGSBdJ92vM42m?si=ef36256a092a4642",
  youtubeMusic: "https://music.youtube.com/watch?v=ZD6rXLXZOEI",
  appleMusic: "https://music.apple.com/us/album/bad-guy/1450695723?i=1450695739",
};

describe("Music Platform Scraping Integration Tests", () => {
  let bot: MusicBot;

  beforeAll(() => {
    const testConfig = {
      telegramToken: "test-token-not-used",
      debug: false, // Set to true to see debug output
      maxConcurrentFetches: 8,
      maxConcurrentMessages: 32,
    };

    bot = new MusicBot(testConfig, false);
  });

  describe("Spotify Extraction", () => {
    test("should extract 'bad guy' by Billie Eilish from Spotify", async () => {
      const info = await bot.getSpotifyInfo(TEST_SONG.spotify);

      expect(info).not.toBeNull();
      expect(info!.title.toLowerCase()).toBe("bad guy");
      expect(info!.artist.toLowerCase()).toBe("billie eilish");
      expect(info!.platform).toBe("Spotify");

      // Critical: artist must not be empty
      expect(info!.artist).not.toBe("");
      expect(info!.artist.trim()).toBeTruthy();

      // Test display format
      const display = `${info!.title} by ${info!.artist}`;
      expect(display.toLowerCase()).toBe("bad guy by billie eilish");

      console.log("✅ Spotify extraction:", info);
      console.log("   Display:", display);
    }, 10000);
  });

  describe("YouTube Music Extraction", () => {
    test("should extract 'bad guy' by Billie Eilish from YouTube Music", async () => {
      const info = await bot.getYouTubeInfo(TEST_SONG.youtubeMusic);

      expect(info).not.toBeNull();

      // Title should be just "bad guy", NOT "Billie Eilish - bad guy"
      expect(info!.title.toLowerCase()).toBe("bad guy");

      // Artist should be clean
      expect(info!.artist.toLowerCase()).toBe("billie eilish");
      expect(info!.platform).toBe("YouTube Music");

      // Test display format - should NOT duplicate artist
      const display = `${info!.title} by ${info!.artist}`;
      expect(display.toLowerCase()).toBe("bad guy by billie eilish");
      expect(display.toLowerCase()).not.toContain("billie eilish - bad guy by billie eilish");

      console.log("✅ YouTube Music extraction:", info);
      console.log("   Display:", display);
    }, 10000);

    test("should remove artist prefix from YouTube titles", async () => {
      const info = await bot.getYouTubeInfo(TEST_SONG.youtubeMusic);

      expect(info).not.toBeNull();

      // Regression test: title should NOT start with artist name
      expect(info!.title.toLowerCase()).not.toMatch(/^billie eilish\s*-/);

      // Should be clean title only
      expect(info!.title.toLowerCase()).toBe("bad guy");
    }, 10000);

    test("should clean VEVO and other channel suffixes", async () => {
      const info = await bot.getYouTubeInfo(TEST_SONG.youtubeMusic);

      expect(info).not.toBeNull();
      expect(info!.artist).not.toMatch(/VEVO$/i);
      expect(info!.artist).not.toMatch(/Official$/i);

      console.log("✅ YouTube artist cleaned:", info!.artist);
    }, 10000);
  });

  describe("Apple Music Extraction", () => {
    test("should extract 'bad guy' by Billie Eilish from Apple Music", async () => {
      const info = await bot.getAppleMusicInfo(TEST_SONG.appleMusic);

      expect(info).not.toBeNull();
      expect(info!.title.toLowerCase()).toBe("bad guy");
      expect(info!.artist.toLowerCase()).toBe("billie eilish");
      expect(info!.platform).toBe("Apple Music");
      expect(info!.originalURL).toBe(TEST_SONG.appleMusic);

      console.log("✅ Apple Music extraction:", info);
    }, 10000);

    test("should NOT duplicate artist in title", async () => {
      const info = await bot.getAppleMusicInfo(TEST_SONG.appleMusic);

      expect(info).not.toBeNull();

      // Regression test: title should NOT contain "by Artist"
      expect(info!.title.toLowerCase()).not.toContain("by billie eilish");
      expect(info!.title.toLowerCase()).toBe("bad guy");

      // Test display format
      const display = `${info!.title} by ${info!.artist}`;
      expect(display.toLowerCase()).toBe("bad guy by billie eilish");

      console.log("✅ Apple Music title check:", {
        title: info!.title,
        artist: info!.artist,
        display,
      });
    }, 10000);
  });

  describe("Cross-Platform Consistency", () => {
    test("all platforms should return clean, consistent data", async () => {
      const [spotify, youtube, apple] = await Promise.all([
        bot.getSpotifyInfo(TEST_SONG.spotify),
        bot.getYouTubeInfo(TEST_SONG.youtubeMusic),
        bot.getAppleMusicInfo(TEST_SONG.appleMusic),
      ]);

      expect(spotify).not.toBeNull();
      expect(youtube).not.toBeNull();
      expect(apple).not.toBeNull();

      // All titles should be clean (no artist prefix)
      expect(spotify!.title.toLowerCase()).toBe("bad guy");
      expect(youtube!.title.toLowerCase()).toBe("bad guy");
      expect(apple!.title.toLowerCase()).toBe("bad guy");

      // All artists must exist and be clean
      expect(spotify!.artist.trim()).toBeTruthy();
      expect(youtube!.artist.trim()).toBeTruthy();
      expect(apple!.artist.trim()).toBeTruthy();

      expect(spotify!.artist.toLowerCase()).toBe("billie eilish");
      expect(youtube!.artist.toLowerCase()).toBe("billie eilish");
      expect(apple!.artist.toLowerCase()).toBe("billie eilish");

      // Test display format for all platforms
      const spotifyDisplay = `${spotify!.title} by ${spotify!.artist}`;
      const youtubeDisplay = `${youtube!.title} by ${youtube!.artist}`;
      const appleDisplay = `${apple!.title} by ${apple!.artist}`;

      expect(spotifyDisplay.toLowerCase()).toBe("bad guy by billie eilish");
      expect(youtubeDisplay.toLowerCase()).toBe("bad guy by billie eilish");
      expect(appleDisplay.toLowerCase()).toBe("bad guy by billie eilish");

      console.log("✅ Cross-platform comparison:");
      console.log("  Spotify:", spotify!.title, "by", spotify!.artist, "→", spotifyDisplay);
      console.log("  YouTube:", youtube!.title, "by", youtube!.artist, "→", youtubeDisplay);
      console.log("  Apple:", apple!.title, "by", apple!.artist, "→", appleDisplay);
    }, 15000);
  });

  describe("Display Format Validation", () => {
    test("should produce clean display format without duplication", async () => {
      const platforms = [
        { name: "Spotify", url: TEST_SONG.spotify, fn: (url: string) => bot.getSpotifyInfo(url) },
        { name: "YouTube", url: TEST_SONG.youtubeMusic, fn: (url: string) => bot.getYouTubeInfo(url) },
        { name: "Apple", url: TEST_SONG.appleMusic, fn: (url: string) => bot.getAppleMusicInfo(url) },
      ];

      for (const platform of platforms) {
        const info = await platform.fn(platform.url);
        expect(info).not.toBeNull();

        const display = `${info!.title} by ${info!.artist}`;

        // Should not have duplicated artist
        const lowerDisplay = display.toLowerCase();
        const artistCount = (lowerDisplay.match(/billie eilish/g) || []).length;
        expect(artistCount).toBe(1);

        // Should not have malformed patterns
        expect(display).not.toMatch(/\s+-\s+.*\s+by\s+/); // "Artist - Title by Artist"
        expect(display).not.toMatch(/\s+by\s+.*\s+by\s+/); // "Title by Artist by Artist"

        console.log(`✅ ${platform.name} display format:`, display);
      }
    }, 20000);
  });
});
