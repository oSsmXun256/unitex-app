import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildProfileUrl,
  buildSearchUrl,
  buildArtifactMeta,
  decideAfterSearch,
  detectChallenge,
  dedupeCandidates,
  extractCandidatesFromAnchors,
  extractIdsFromText,
  extractProfileFields,
  idFromHref,
  parseNextData,
  pickExactMatch,
  summarizeProfileResult,
} from "../lib/uniteapi-core.mjs";

import { probePlayer } from "../lib/uniteapi-probe.mjs";

describe("URL構築", () => {
  it("日本語ユーザー名をURLエンコードして検索URLを生成する", () => {
    const url = buildSearchUrl("テストプレイヤー1");
    assert.equal(
      url,
      "https://uniteapi.dev/en/search?q=%E3%83%86%E3%82%B9%E3%83%88%E3%83%97%E3%83%AC%E3%82%A4%E3%83%A4%E3%83%BC1"
    );
    assert.ok(url.includes("/en/search?q="));
  });

  it("プロフィールURLを数値IDから生成する", () => {
    assert.equal(
      buildProfileUrl("5426864189702455712"),
      "https://uniteapi.dev/en/p/5426864189702455712"
    );
  });
});

describe("ID抽出", () => {
  it("/en/p/{id} 形式のリンクからIDを抽出する", () => {
    const anchors = [
      { href: "/en/p/5426864189702455712", text: "テストプレイヤー0" },
      { href: "https://uniteapi.dev/en/p/1234567890123?x=1", text: "abc" },
      { href: "/ja/p/7654321098765", text: "relative" },
    ];
    const ids = anchors.map((a) => idFromHref(a.href));
    assert.deepEqual(ids, ["5426864189702455712", "1234567890123", "7654321098765"]);
  });

  it("JSON内でエスケープされたURLからもIDを抽出する", () => {
    const escapedSlash = '{"profile":"https:\\/\\/uniteapi.dev\\/en\\/p\\/12345678901"}';
    const unicodeEscaped = '{"x":"\\u002Fen\\u002Fp\\u002F98765432109"}';
    assert.deepEqual(extractIdsFromText(escapedSlash), ["12345678901"]);
    assert.deepEqual(extractIdsFromText(unicodeEscaped), ["98765432109"]);
  });

  it("同一IDの候補を重複除去する(ラベルは空でない方を優先)", () => {
    const candidates = [
      { id: "5426864189702455712", label: "" },
      { id: "5426864189702455712", label: "テストプレイヤー0" },
      { id: "5426864189702455712", label: "" },
      { id: "1234567890123", label: "other" },
    ];
    const result = dedupeCandidates(candidates);
    assert.equal(result.length, 2);
    assert.deepEqual(result[0], { id: "5426864189702455712", label: "テストプレイヤー0" });
    assert.deepEqual(extractCandidatesFromAnchors([
      { href: "/en/p/1112223334445", text: "a" },
      { href: "/en/p/1112223334445", text: "b" },
    ]), [{ id: "1112223334445", label: "a" }]);
  });
});

describe("候補選択", () => {
  const candidates = [
    { id: "1111111111111", label: "TestPlayer0" },
    { id: "2222222222222", label: "otherplayer_sub" },
    { id: "3333333333333", label: "OtherPlayer" },
  ];

  it("完全一致ユーザー名の候補を優先する(大文字小文字は同一視)", () => {
    const result = pickExactMatch(candidates, "TESTPLAYER0");
    assert.equal(result.status, "unique");
    assert.equal(result.chosen.id, "1111111111111");
  });

  it("完全一致なしの場合は勝手に選択しない", () => {
    const result = pickExactMatch(candidates, "テストプレイヤー1");
    assert.equal(result.status, "none");
    assert.equal(result.chosen, null);
    const decision = decideAfterSearch({
      httpStatus: 200,
      title: "search",
      html: "",
      anchors: candidates.map((c) => ({ href: `/en/p/${c.id}`, text: c.label })),
      query: "テストプレイヤー1",
    });
    assert.equal(decision.action, "no_id");
    assert.equal(decision.profileUrl, null);
    assert.equal(decision.candidates.length, 3);
  });

  it("完全一致が複数ある場合も勝手に選択しない", () => {
    const duplicated = [
      { id: "1111111111111", label: "TestPlayer0" },
      { id: "4444444444444", label: "testplayer0" },
    ];
    const result = pickExactMatch(duplicated, "TestPlayer0");
    assert.equal(result.status, "multiple");
    assert.equal(result.chosen, null);
  });
});

describe("Cloudflare検出", () => {
  it("タイトル Just a moment を検出する", () => {
    const reasons = detectChallenge({ title: "Just a moment..." });
    assert.ok(reasons.includes("title_just_a_moment"));
  });

  it("HTMLマーカー(_cf_chl_opt等)を検出する", () => {
    const html = '<script>window._cf_chl_opt={};</script><div id="cf-chl"></div>';
    const reasons = detectChallenge({ html });
    assert.ok(reasons.some((r) => r === "marker:_cf_chl_opt"));
    assert.ok(reasons.some((r) => r === "marker:cf-chl"));
  });

  it("Turnstileのiframe/要素を検出する", () => {
    const html =
      '<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile"></iframe>';
    const reasons = detectChallenge({ html });
    assert.ok(reasons.some((r) => r.startsWith("turnstile:")));
  });

  it("HTTP 403を検出し、正常ページは検出しない", () => {
    assert.ok(detectChallenge({ httpStatus: 403 }).includes("http_403"));
    assert.deepEqual(
      detectChallenge({ httpStatus: 200, title: "player", html: "<html></html>" }),
      []
    );
  });
});

describe("プロフィール解析", () => {
  const fixtureNextData = {
    props: {
      pageProps: {
        player: {
          name: "テストプレイヤー1",
          level: 42,
          rankClass: "Master",
          masterPoints: 1500,
          winRate: 58.5,
          wins: 120,
          totalBattles: 205,
          usedPokemon: [{ name: "Absol" }, { name: "Zeraora" }],
        },
        battleHistory: [
          { battleId: "b1", result: "win" },
          { battleId: "b2", result: "loss" },
        ],
      },
    },
  };

  it("埋め込みJSONから主要項目を抽出する", () => {
    const { fields, sources } = extractProfileFields(fixtureNextData, {});
    assert.equal(fields.playerName, "テストプレイヤー1");
    assert.equal(fields.level, 42);
    assert.equal(fields.rank, "Master");
    assert.equal(fields.masterPoints, 1500);
    assert.equal(fields.winRate, 58.5);
    assert.equal(fields.wins, 120);
    assert.equal(fields.totalBattles, 205);
    assert.deepEqual(fields.usedPokemon, ["Absol", "Zeraora"]);
    assert.equal(fields.recentMatches.length, 2);
    assert.match(sources.playerName, /^next_data:/);
  });

  it("pokemon配下のnameをプレイヤー名と誤認しない", () => {
    const tricky = {
      pokemon: [{ name: "Absol" }],
      player: { name: "RealPlayer" },
    };
    const { fields } = extractProfileFields(tricky, {});
    assert.equal(fields.playerName, "RealPlayer");
  });

  it("型不正・範囲外の値は成功扱いせずnullのままにする", () => {
    const bad = {
      player: {
        name: 123,
        level: 99999,
        winRate: 250,
        masterPoints: -5,
      },
    };
    const { fields } = extractProfileFields(bad, {});
    assert.equal(fields.playerName, null);
    assert.equal(fields.level, null);
    assert.equal(fields.winRate, null);
    assert.equal(fields.masterPoints, null);
  });

  it("DOMヒント(h1)はJSONで取得できなかった場合のみ使用する", () => {
    const domOnly = extractProfileFields(null, { h1Text: "DomOnlyPlayer" });
    assert.equal(domOnly.fields.playerName, "DomOnlyPlayer");
    const preferJson = extractProfileFields(fixtureNextData, { h1Text: "H1Name" });
    assert.equal(preferJson.fields.playerName, "テストプレイヤー1");
  });

  it("何も取得できない場合はprofile_parse_failedとなる", () => {
    const result = summarizeProfileResult({
      query: "q",
      playerId: "1234567890123",
      profileUrl: buildProfileUrl("1234567890123"),
      nextDataFound: false,
      extracted: extractProfileFields(null, {}),
    });
    assert.equal(result.status, "profile_parse_failed");
    assert.equal(result.fields.playerName, null);
  });

  it("NEXT_DATAのJSONパース失敗時にnullを返す", () => {
    assert.equal(parseNextData('<script id="__NEXT_DATA__">{broken</script>'), null);
    assert.equal(parseNextData("<html></html>"), null);
  });
});

describe("probePlayerフロー(io注入)", () => {
  const SEARCH_URL = buildSearchUrl("テストプレイヤー1");
  const GOOD_ID = "1112223334445";
  const PROFILE_URL = buildProfileUrl(GOOD_ID);

  function makeIo({ openError = null, pages = {} } = {}) {
    const calls = { gotoUrls: [], artifacts: [], results: [], screenshots: [], logs: [] };
    let closeCount = 0;
    const io = {
      calls,
      isClosed: () => closeCount > 0,
      async open() {
        if (openError) throw new Error(openError);
        let lastState = null;
        return {
          async goto(url) {
            calls.gotoUrls.push(url);
            const pageState = pages[url];
            if (!pageState) throw new Error(`navigation_failed: ${url}`);
            lastState = pageState;
            const { anchors: _anchors, ...state } = pageState;
            return state;
          },
          async anchors() {
            return lastState?.anchors ?? [];
          },
          async screenshot() {},
          async close() {
            closeCount += 1;
          },
        };
      },
      saveArtifact(stage, safeName, state, reasons) {
        calls.artifacts.push({ stage, meta: buildArtifactMeta({
          stage,
          url: state.url,
          httpStatus: state.httpStatus,
          title: state.title,
          detectedReasons: reasons,
        })});
      },
      saveResult(result) {
        calls.results.push(result);
        return "result.json";
      },
      log(...args) {
        calls.logs.push(args.join(" "));
      },
    };
    io.screenshot = async () => {};
    return io;
  }

  const okSearchPage = {
    httpStatus: 200,
    title: "search",
    html: `<html><body>${PROFILE_URL}</body></html>`,
    h1Text: null,
    anchors: [
      { href: `/en/p/${GOOD_ID}`, text: "テストプレイヤー1" },
      { href: "/en/p/9998887776665", text: "SomeoneElse" },
    ],
  };

  const okProfilePage = {
    httpStatus: 200,
    title: "profile",
    html:
      '<html><head><script id="__NEXT_DATA__" type="application/json">' +
      JSON.stringify({
        props: { pageProps: { player: { name: "テストプレイヤー1", level: 10, winRate: 50.0 } } },
      }) +
      "</script></head><body></body></html>",
    h1Text: "テストプレイヤー1",
  };

  it("正常系: 検索→ID取得→プロフィール解析まで成功し終了コード0", async () => {
    const io = makeIo({ pages: { [SEARCH_URL]: okSearchPage, [PROFILE_URL]: okProfilePage } });
    const outcome = await probePlayer({ query: "テストプレイヤー1" }, io);
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(callsOf(io, "gotoUrls"), [SEARCH_URL, PROFILE_URL]);
    assert.equal(outcome.result.status, "ok");
    assert.equal(outcome.result.fields.playerName, "テストプレイヤー1");
    assert.equal(outcome.result.playerId, GOOD_ID);
    assert.ok(io.isClosed());
  });

  it("検索段階でChallengeならプロフィールへ進まず終了コード3", async () => {
    const challengeSearch = {
      httpStatus: 403,
      title: "Just a moment...",
      html: "<html>window._cf_chl_opt=1;challenge-platform</html>",
      h1Text: null,
      anchors: [],
    };
    const io = makeIo({ pages: { [SEARCH_URL]: challengeSearch, [PROFILE_URL]: okProfilePage } });
    const outcome = await probePlayer({ query: "テストプレイヤー1" }, io);
    assert.equal(outcome.exitCode, 3);
    assert.ok(outcome.reasons.length > 0);
    assert.deepEqual(callsOf(io, "gotoUrls"), [SEARCH_URL]);
    assert.ok(io.isClosed());
  });

  it("ブラウザ起動失敗時は終了コード2", async () => {
    const io = makeIo({ openError: "launch failed" });
    const outcome = await probePlayer({ query: "x" }, io);
    assert.equal(outcome.exitCode, 2);
  });

  it("検索ナビゲーション失敗時も終了コード2でブラウザを閉じる", async () => {
    const io = makeIo({ pages: {} });
    const outcome = await probePlayer({ query: "x" }, io);
    assert.equal(outcome.exitCode, 2);
    assert.ok(io.isClosed());
  });

  it("ID特定不可は終了コード4でブラウザを閉じる", async () => {
    const query = "nobody";
    const searchUrl = buildSearchUrl(query);
    const noResultPage = {
      httpStatus: 200,
      title: "search",
      html: "<html><body>".padEnd(600, "x") + "</body></html>",
      h1Text: null,
      anchors: [],
    };
    const io = makeIo({ pages: { [searchUrl]: noResultPage } });
    const outcome = await probePlayer({ query }, io);
    assert.equal(outcome.exitCode, 4);
    assert.ok(io.isClosed());
  });

  it("--id指定時は検索ページへアクセスしない", async () => {
    const io = makeIo({ pages: { [PROFILE_URL]: okProfilePage } });
    const outcome = await probePlayer({ query: null, playerId: GOOD_ID }, io);
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(callsOf(io, "gotoUrls"), [PROFILE_URL]);
  });

  it("成果物メタにはCookieや認証ヘッダーを含まない", async () => {
    const io = makeIo({ pages: { [SEARCH_URL]: okSearchPage, [PROFILE_URL]: okProfilePage } });
    await probePlayer({ query: "テストプレイヤー1" }, io);
    for (const artifact of io.calls.artifacts) {
      assert.deepEqual(Object.keys(artifact.meta).sort(), [
        "capturedAt",
        "detectedReasons",
        "httpStatus",
        "pageTitle",
        "stage",
        "tool",
        "url",
      ]);
    }
    assert.ok(io.calls.artifacts.length >= 2);
  });
});

function callsOf(io, key) {
  return io.calls[key];
}
