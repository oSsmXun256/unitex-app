import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import {
  buildArtifactMeta,
  buildProfileUrl,
  buildSearchUrl,
  decideAfterSearch,
  detectChallenge,
  extractProfileFields,
  parseNextData,
  summarizeProfileResult,
} from "./uniteapi-core.mjs";

const OUTPUT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "output"
);
const PAGE_TIMEOUT_MS = 30000;
const RESULTS_WAIT_MS = 15000;

export function createPlaywrightIo(log = console.log) {
  let context = null;
  let page = null;

  async function open() {
    const browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      locale: "en-US",
      timezoneId: "Asia/Tokyo",
      viewport: { width: 1280, height: 800 },
    });
    page = await context.newPage();
    return {
      async goto(url, waitForSelector = null) {
        const response = await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: PAGE_TIMEOUT_MS,
        });
        if (waitForSelector) {
          await page
            .waitForSelector(waitForSelector, { timeout: RESULTS_WAIT_MS })
            .catch(() => null);
        }
        const httpStatus = response ? response.status() : null;
        const title = await page.title().catch(() => "");
        const html = await page.content().catch(() => "");
        const h1Text = await page
          .locator("h1")
          .first()
          .textContent()
          .catch(() => null);
        return { url, httpStatus, title, html, h1Text };
      },
      async anchors() {
        return page.$$eval("a[href]", (elements) =>
          elements.map((element) => ({
            href: element.getAttribute("href") ?? "",
            text: (element.textContent ?? "").trim(),
          }))
        );
      },
      async screenshot(filePath) {
        await page.screenshot({ path: filePath, fullPage: false });
      },
      async close() {
        try {
          if (context) {
            await context.close();
            context = null;
            page = null;
          }
        } finally {
          await browser.close();
        }
      },
    };
  }

  return {
    open,
    saveArtifact(stage, safeName, state, detectedReasons) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
      const base = `uniteapi_${stage}_${safeName}_${ts}`;
      const meta = buildArtifactMeta({
        stage,
        url: state.url,
        httpStatus: state.httpStatus,
        title: state.title,
        detectedReasons,
      });
      fs.writeFileSync(
        path.join(OUTPUT_DIR, `${base}_meta.json`),
        JSON.stringify(meta, null, 2),
        "utf8"
      );
      if (state.html) {
        fs.writeFileSync(path.join(OUTPUT_DIR, `${base}.html`), state.html, "utf8");
      }
      return base;
    },
    saveResult(result) {
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const ts = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
      const filePath = path.join(OUTPUT_DIR, `uniteapi_result_${ts}.json`);
      fs.writeFileSync(filePath, JSON.stringify(result, null, 2), "utf8");
      return filePath;
    },
    async screenshot(session, filePath) {
      await session.screenshot(filePath);
    },
    log,
  };
}

function safeNameFor(text) {
  const ascii = String(text ?? "query")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 30);
  return ascii || "query";
}

export async function probePlayer({ query = null, playerId = null }, io) {
  let session;
  try {
    session = await io.open();
  } catch (error) {
    return { exitCode: 2, error: `browser_launch_failed: ${error.message}` };
  }

  try {
    let effectivePlayerId = playerId;
    let profileUrl = playerId ? buildProfileUrl(playerId) : null;

    if (!effectivePlayerId) {
      const searchUrl = buildSearchUrl(query);
      io.log(`[1] 検索ページを開く: ${searchUrl}`);
      let searchState;
      try {
        searchState = await session.goto(searchUrl, 'a[href*="/p/"]');
      } catch (error) {
        io.log(`  検索ページへの移動失敗: ${error.message}`);
        return { exitCode: 2, error: `search_navigation_failed: ${error.message}` };
      }

      const reasons = detectChallenge(searchState);
      io.saveArtifact("search", safeNameFor(query), searchState, reasons);
      io.log(`  status=${searchState.httpStatus}, title="${searchState.title}"`);

      if (reasons.length > 0) {
        await io.screenshot(session, path.join(OUTPUT_DIR, "uniteapi_search_challenge.png"));
        io.log(`  Cloudflare Challenge を検出: ${reasons.join(", ")}`);
        io.log("  -> 回避せず終了します(リトライなし)。");
        return { exitCode: 3, reasons };
      }

      const decision = decideAfterSearch({
        httpStatus: searchState.httpStatus,
        title: searchState.title,
        html: searchState.html,
        anchors: await session.anchors(),
        query,
      });

      if (decision.action === "blocked") {
        await io.screenshot(session, path.join(OUTPUT_DIR, "uniteapi_search_challenge.png"));
        return { exitCode: 3, reasons: decision.reasons };
      }

      if (decision.action !== "goto_profile") {
        const minimalHtml = String(searchState.html ?? "").trim().length < 500;
        io.log(`  候補数: ${decision.candidates.length}`);
        for (const candidate of decision.candidates.slice(0, 10)) {
          io.log(`    - id=${candidate.id} label="${candidate.label || "(不明)"}"`);
        }
        if (minimalHtml) {
          io.log("  -> 検索結果が時間内に表示されませんでした(ブロックの可能性)。");
          return { exitCode: 3, reasons: ["search_results_not_found_in_time"] };
        }
        io.log("  -> 完全一致するIDを特定できませんでした。曖昧な選択はしません。");
        return { exitCode: 4, candidates: decision.candidates, pick: decision.pick };
      }

      effectivePlayerId = decision.playerId;
      profileUrl = decision.profileUrl;
      io.log(`  ユーザーID取得: ${effectivePlayerId}`);
    }

    io.log(`[2] プロフィールページを開く: ${profileUrl}`);
    let profileState;
    try {
      profileState = await session.goto(profileUrl);
    } catch (error) {
      return { exitCode: 2, error: `profile_navigation_failed: ${error.message}` };
    }

    const profileReasons = detectChallenge(profileState);
    io.saveArtifact("profile", safeNameFor(effectivePlayerId), profileState, profileReasons);
    io.log(`  status=${profileState.httpStatus}, title="${profileState.title}"`);

    if (profileReasons.length > 0) {
      await io.screenshot(session, path.join(OUTPUT_DIR, "uniteapi_profile_challenge.png"));
      io.log(`  Cloudflare Challenge を検出: ${profileReasons.join(", ")}`);
      return { exitCode: 3, reasons: profileReasons };
    }

    const nextData = parseNextData(profileState.html);
    const extracted = extractProfileFields(nextData, { h1Text: profileState.h1Text });
    const result = summarizeProfileResult({
      query,
      playerId: effectivePlayerId,
      profileUrl,
      nextDataFound: Boolean(nextData),
      extracted,
    });

    const resultPath = io.saveResult(result);
    io.log(JSON.stringify(result.fields, null, 2));
    io.log(`  結果JSON保存: ${resultPath}`);

    if (result.status !== "ok") {
      io.log("  -> プロフィール解析に失敗しました(既知項目を1つも取得できず)。");
      return { exitCode: 5, result };
    }
    return { exitCode: 0, result };
  } finally {
    await session.close().catch(() => {});
  }
}
