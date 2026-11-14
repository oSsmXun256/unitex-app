import { MATCH_SCREEN_TYPES, UNITE_API_SCREEN_TYPE } from './layout.js';

/** Return the stable Detail → Battle Data ordering used in the fingerprint. */
export function fingerprintParts(screens = {}) {
  if (screens[UNITE_API_SCREEN_TYPE]?.file) {
    return [{ type: UNITE_API_SCREEN_TYPE, file: screens[UNITE_API_SCREEN_TYPE].file }];
  }
  return MATCH_SCREEN_TYPES
    .filter((type) => screens[type]?.file)
    .map((type) => ({ type, file: screens[type].file }));
}

function hex(bytes) {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}

/**
 * Hash the two source images without uploading them.  Type markers and
 * lengths make the ordered pair unambiguous even when the image bytes match.
 */
export async function computeMatchFingerprint(screens = {}) {
  const hasUniteApi = Boolean(screens[UNITE_API_SCREEN_TYPE]?.file);
  const hasOfficial = MATCH_SCREEN_TYPES.some((type) => screens[type]?.file);
  if (hasUniteApi && hasOfficial) {
    throw new Error('UniteAPIと公式結果画面は同時にfingerprintへ指定できません');
  }
  const parts = fingerprintParts(screens);
  const validOfficialPair = parts.length === MATCH_SCREEN_TYPES.length && parts.every((part, index) => part.type === MATCH_SCREEN_TYPES[index]);
  const validUniteApi = parts.length === 1 && parts[0].type === UNITE_API_SCREEN_TYPE;
  if (!validOfficialPair && !validUniteApi) {
    throw new Error('DetailとBattle Dataの2画像が必要です');
  }
  const encoded = [];
  let total = 0;
  for (const { type, file } of parts) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const marker = new TextEncoder().encode(`${type}\0${bytes.byteLength}\0`);
    encoded.push(marker, bytes);
    total += marker.byteLength + bytes.byteLength;
  }
  const source = new Uint8Array(total);
  let offset = 0;
  for (const bytes of encoded) {
    source.set(bytes, offset);
    offset += bytes.byteLength;
  }
  const digest = await crypto.subtle.digest('SHA-256', source);
  return `sha256:${hex(new Uint8Array(digest))}`;
}
