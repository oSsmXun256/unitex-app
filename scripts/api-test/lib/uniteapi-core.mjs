export const SEARCH_URL_BASE = "https://uniteapi.dev/en/search";
export const PROFILE_URL_BASE = "https://uniteapi.dev/en/p";

const PROFILE_HREF_RE = /\/(?:en\/)?p\/(\d{7,})(?=[/?#\s"']|$)/g;

export function buildSearchUrl(query) {
  const params = new URLSearchParams({ q: query });
  return `${SEARCH_URL_BASE}?${params.toString()}`;
}

export function buildProfileUrl(playerId) {
  return `${PROFILE_URL_BASE}/${playerId}`;
}

function normalizeEscapes(text) {
  return String(text)
    .replaceAll("\\u002f", "/")
    .replaceAll("\\u002F", "/")
    .replaceAll("\\/", "/");
}

export function extractIdsFromText(text) {
  const normalized = normalizeEscapes(text);
  const ids = [];
  for (const match of normalized.matchAll(PROFILE_HREF_RE)) {
    ids.push(match[1]);
  }
  return [...new Set(ids)];
}

export function idFromHref(href) {
  if (typeof href !== "string") return null;
  const ids = extractIdsFromText(href);
  return ids.length > 0 ? ids[0] : null;
}

export function dedupeCandidates(candidates) {
  const byId = new Map();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (!candidate || typeof candidate.id !== "string" || !/^\d{7,}$/.test(candidate.id)) {
      continue;
    }
    const label = typeof candidate.label === "string" ? candidate.label.trim() : "";
    if (!byId.has(candidate.id)) {
      byId.set(candidate.id, { id: candidate.id, label });
    } else if (!byId.get(candidate.id).label && label) {
      byId.set(candidate.id, { id: candidate.id, label });
    }
  }
  return [...byId.values()];
}

export function extractCandidatesFromAnchors(anchors) {
  const pairs = [];
  for (const anchor of Array.isArray(anchors) ? anchors : []) {
    if (!anchor || typeof anchor !== "object") continue;
    const id = idFromHref(anchor.href);
    if (!id) continue;
    const label = typeof anchor.text === "string" ? anchor.text : "";
    pairs.push({ id, label });
  }
  return dedupeCandidates(pairs);
}

function normalizeName(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function pickExactMatch(candidates, query) {
  const list = dedupeCandidates(candidates);
  if (list.length === 0) {
    return { status: "none", chosen: null, exactMatches: [], candidates: list };
  }
  const target = normalizeName(query);
  const exactMatches = list.filter((c) => c.label !== "" && normalizeName(c.label) === target);
  if (exactMatches.length === 1) {
    return { status: "unique", chosen: exactMatches[0], exactMatches, candidates: list };
  }
  return {
    status: exactMatches.length > 1 ? "multiple" : "none",
    chosen: null,
    exactMatches,
    candidates: list,
  };
}

const CHALLENGE_MARKERS = ["_cf_chl_opt", "cf-chl", "challenge-platform"];
const TURNSTILE_MARKERS = ["challenges.cloudflare.com", "cf-turnstile", "cf-turnstile-response"];

export function detectChallenge({ httpStatus = null, title = "", html = "" } = {}) {
  const reasons = [];
  if (httpStatus === 403) reasons.push("http_403");
  if (/just a moment/i.test(String(title ?? ""))) reasons.push("title_just_a_moment");
  const body = String(html ?? "");
  for (const marker of CHALLENGE_MARKERS) {
    if (body.includes(marker)) reasons.push(`marker:${marker}`);
  }
  for (const marker of TURNSTILE_MARKERS) {
    if (body.includes(marker)) reasons.push(`turnstile:${marker}`);
  }
  return reasons;
}

export function decideAfterSearch({ httpStatus = null, title = "", html = "", anchors = [], query = "" }) {
  const challengeReasons = detectChallenge({ httpStatus, title, html });
  if (challengeReasons.length > 0) {
    return { action: "blocked", reasons: challengeReasons, candidates: [], pick: null };
  }
  let candidates = extractCandidatesFromAnchors(anchors);
  if (candidates.length === 0) {
    candidates = extractIdsFromText(html).map((id) => ({ id, label: "" }));
  }
  const pick = pickExactMatch(candidates, query);
  if (pick.status === "unique") {
    return {
      action: "goto_profile",
      playerId: pick.chosen.id,
      profileUrl: buildProfileUrl(pick.chosen.id),
      candidates,
      pick,
      reasons: [],
    };
  }
  return { action: "no_id", playerId: null, profileUrl: null, candidates, pick, reasons: [] };
}

export function parseNextData(html) {
  const match = /<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(
    String(html ?? "")
  );
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

const FIELD_SPECS = [
  {
    key: "playerName",
    keys: new Set(["name", "playerName", "nickname"]),
    validate: (v) =>
      typeof v === "string" && v.trim().length >= 1 && v.trim().length <= 32,
  },
  {
    key: "level",
    keys: new Set(["level", "trainerLevel"]),
    validate: (v) => Number.isInteger(v) && v > 0 && v <= 999,
  },
  {
    key: "rank",
    keys: new Set(["rank", "rankClass", "rankName"]),
    validate: (v) => typeof v === "string" && v.trim().length >= 1 && v.trim().length <= 32,
  },
  {
    key: "masterPoints",
    keys: new Set(["masterPoint", "masterPoints"]),
    validate: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
  },
  {
    key: "winRate",
    keys: new Set(["winRate", "win_rate"]),
    validate: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100,
  },
  {
    key: "wins",
    keys: new Set(["wins", "totalWins"]),
    validate: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
  },
  {
    key: "totalBattles",
    keys: new Set(["totalBattles", "battles"]),
    validate: (v) => Number.isInteger(v) && v >= 0 && v <= 100000000,
  },
];

const BLOCKED_PATH_SEGMENTS = new Set([
  "pokemon",
  "pokemons",
  "pokemonStats",
  "battleHistory",
  "recentBattles",
  "battles",
  "matches",
  "items",
  "heldItems",
  "battleItems",
  "moves",
]);

function walk(node, visit, path = []) {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => walk(item, visit, path.concat(index)));
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    visit(key, value, path.concat(key));
    walk(value, visit, path.concat(key));
  }
}

function pathHasBlockedSegment(pathSegments) {
  return pathSegments.some((segment) => BLOCKED_PATH_SEGMENTS.has(segment));
}

function shortestPath(paths) {
  return paths.sort((a, b) => a.path.length - b.path.length)[0] ?? null;
}

export function extractProfileFields(nextData, domHints = {}) {
  const fields = {
    playerName: null,
    level: null,
    rank: null,
    masterPoints: null,
    winRate: null,
    wins: null,
    totalBattles: null,
    usedPokemon: null,
    recentMatches: null,
  };
  const sources = {};

  if (nextData && typeof nextData === "object") {
    for (const spec of FIELD_SPECS) {
      const hits = [];
      walk(nextData, (key, value, path) => {
        if (spec.keys.has(key) && spec.validate(value) && !pathHasBlockedSegment(path.slice(0, -1))) {
          hits.push({ path: path.join("."), value });
        }
      });
      const best = shortestPath(hits);
      if (best) {
        fields[spec.key] = best.value;
        sources[spec.key] = `next_data:${best.path}`;
      }
    }

    for (const key of ["usedPokemon", "pokemonStats", "pokemon"]) {
      const found = [];
      walk(nextData, (k, value, path) => {
        if (k !== key || !Array.isArray(value) || found.length > 0) return;
        if (pathHasBlockedSegment(path.slice(0, -1))) return;
        const names = value
          .filter(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              typeof entry.name === "string" &&
              entry.name.trim().length > 0
          )
          .map((entry) => entry.name)
          .slice(0, 30);
        if (names.length > 0) found.push(...names);
      });
      if (found.length > 0) {
        fields.usedPokemon = found;
        sources.usedPokemon = `next_data:${key}[]`;
        break;
      }
    }

    for (const key of ["battleHistory", "recentBattles"]) {
      const found = [];
      walk(nextData, (k, value, path) => {
        if (k !== key || !Array.isArray(value) || found.length > 0) return;
        if (pathHasBlockedSegment(path.slice(0, -1))) return;
        const entries = value
          .filter((entry) => entry && typeof entry === "object")
          .slice(0, 10);
        if (entries.length > 0) found.push(...entries);
      });
      if (found.length > 0) {
        fields.recentMatches = found;
        sources.recentMatches = `next_data:${key}[]`;
        break;
      }
    }
  }

  if (
    fields.playerName === null &&
    typeof domHints.h1Text === "string" &&
    domHints.h1Text.trim().length >= 1 &&
    domHints.h1Text.trim().length <= 32 &&
    !/just a moment/i.test(domHints.h1Text)
  ) {
    fields.playerName = domHints.h1Text.trim();
    sources.playerName = "dom:h1";
  }

  return { fields, sources };
}

export function summarizeProfileResult({
  query,
  playerId,
  profileUrl,
  nextDataFound,
  extracted,
}) {
  const { fields, sources } = extracted;
  const filledCount = Object.values(fields).filter((v) => v !== null).length;
  return {
    query,
    playerId: playerId ?? null,
    profileUrl: profileUrl ?? null,
    status: filledCount > 0 || nextDataFound ? "ok" : "profile_parse_failed",
    fieldCount: filledCount,
    fields,
    sources,
  };
}

export function buildArtifactMeta({ stage, url, httpStatus, title, detectedReasons = [] }) {
  return {
    stage,
    url,
    httpStatus,
    pageTitle: title,
    detectedReasons,
    capturedAt: new Date().toISOString(),
    tool: "uniteapi-probe",
  };
}
