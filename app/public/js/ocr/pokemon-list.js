/**
 * Pokémon名の正規リスト(アイコン認識・OCR名前検証用)。
 * 出典: unite-db.com pokemon.json (取得日 2026-08-24)。名前・ロールの事実データのみ。
 *   attribution: data sourced from unite-db.com; Pokémon © Nintendo/Creatures Inc./GAME FREAK inc.
 * 画像バイナリは含まない(規約上、アイコンはホットリンク/参照のみ)。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

export const POKEMON_NAMES = Object.freeze([
  { name: "Absol", role: "Speedster" },
  { name: "Aegislash", role: "All-Rounder" },
  { name: "Alcremie", role: "Supporter" },
  { name: "Armarouge", role: "Attacker" },
  { name: "Articuno", role: "Defender" },
  { name: "Azumarill", role: "All-Rounder" },
  { name: "Blastoise", role: "Defender" },
  { name: "Blaziken", role: "All-Rounder" },
  { name: "Blissey", role: "Supporter" },
  { name: "Buzzwole", role: "All-Rounder" },
  { name: "Ceruledge", role: "All-Rounder" },
  { name: "Chandelure", role: "Attacker" },
  { name: "Charizard", role: "All-Rounder" },
  { name: "Cinderace", role: "Attacker" },
  { name: "Clefable", role: "Supporter" },
  { name: "Comfey", role: "Supporter" },
  { name: "Cramorant", role: "Attacker" },
  { name: "Crustle", role: "Defender" },
  { name: "Darkrai", role: "Speedster" },
  { name: "Decidueye", role: "Attacker" },
  { name: "Delphox", role: "Attacker" },
  { name: "Dhelmise", role: "All-Rounder" },
  { name: "Dodrio", role: "Speedster" },
  { name: "Dragapult", role: "Attacker" },
  { name: "Dragonite", role: "All-Rounder" },
  { name: "Duraludon", role: "Attacker" },
  { name: "Eldegoss", role: "Supporter" },
  { name: "Empoleon", role: "All-Rounder" },
  { name: "Espeon", role: "Attacker" },
  { name: "Falinks", role: "All-Rounder" },
  { name: "Feraligatr", role: "All-Rounder" },
  { name: "Garchomp", role: "All-Rounder" },
  { name: "Gardevoir", role: "Attacker" },
  { name: "Gengar", role: "Speedster" },
  { name: "Glaceon", role: "Attacker" },
  { name: "Goodra", role: "Defender" },
  { name: "Greedent", role: "Defender" },
  { name: "Greninja", role: "Attacker" },
  { name: "Gyarados", role: "All-Rounder" },
  { name: "Ho-Oh", role: "Defender" },
  { name: "Hoopa", role: "Supporter" },
  { name: "Inteleon", role: "Attacker" },
  { name: "Lapras", role: "Defender" },
  { name: "Latias", role: "Supporter" },
  { name: "Latios", role: "Attacker" },
  { name: "Leafeon", role: "Speedster" },
  { name: "Lucario", role: "All-Rounder" },
  { name: "Machamp", role: "All-Rounder" },
  { name: "Mamoswine", role: "Defender" },
  { name: "Mega-Charizard-X", role: "All-Rounder" },
  { name: "Mega-Charizard-Y", role: "All-Rounder" },
  { name: "Mega-Gyarados", role: "All-Rounder" },
  { name: "Mega-Lucario", role: "All-Rounder" },
  { name: "Meganium", role: "Supporter" },
  { name: "Meowscarada", role: "Speedster" },
  { name: "Meowth", role: "Speedster" },
  { name: "Metagross", role: "All-Rounder" },
  { name: "Mew", role: "Attacker" },
  { name: "MewtwoX", role: "All-Rounder" },
  { name: "MewtwoY", role: "Attacker" },
  { name: "Mimikyu", role: "All-Rounder" },
  { name: "Miraidon", role: "Attacker" },
  { name: "Moltres", role: "All-Rounder" },
  { name: "Mr.Mime", role: "Supporter" },
  { name: "Ninetales", role: "Attacker" },
  { name: "Palkia", role: "All-Rounder" },
  { name: "Pawmot", role: "All-Rounder" },
  { name: "Pikachu", role: "Attacker" },
  { name: "Psyduck", role: "Supporter" },
  { name: "Quaquaval", role: "All-Rounder" },
  { name: "Raichu", role: "Attacker" },
  { name: "Rapidash", role: "Speedster" },
  { name: "Reshiram", role: "Attacker" },
  { name: "Sableye", role: "Supporter" },
  { name: "Scizor", role: "All-Rounder" },
  { name: "Scyther", role: "All-Rounder" },
  { name: "Sirfetchd", role: "All-Rounder" },
  { name: "Skeledirge", role: "Attacker" },
  { name: "Slowbro", role: "Defender" },
  { name: "Snorlax", role: "Defender" },
  { name: "Solgaleo", role: "All-Rounder" },
  { name: "Suicune", role: "All-Rounder" },
  { name: "Sylveon", role: "Attacker" },
  { name: "Talonflame", role: "Speedster" },
  { name: "Tinkaton", role: "All-Rounder" },
  { name: "Trevenant", role: "Defender" },
  { name: "Tsareena", role: "All-Rounder" },
  { name: "Typhlosion", role: "Attacker" },
  { name: "Tyranitar", role: "All-Rounder" },
  { name: "Umbreon", role: "Defender" },
  { name: "Urshifu", role: "All-Rounder" },
  { name: "Vaporeon", role: "Defender" },
  { name: "Venusaur", role: "Attacker" },
  { name: "Wigglytuff", role: "Supporter" },
  { name: "Yveltal", role: "Attacker" },
  { name: "Zacian", role: "All-Rounder" },
  { name: "Zapdos", role: "Attacker" },
  { name: "Zeraora", role: "Speedster" },
  { name: "Zoroark", role: "Speedster" },
]);

export const POKEMON_NAMES_SET = new Set(POKEMON_NAMES.map((p) => p.name.toLowerCase()));

/** OCRで読んだ名前に最も近い正規ポケモン名を返す */
export function matchPokemonName(rawName) {
  const text = String(rawName ?? '').trim();
  if (!text) return { name: null, similarity: 0 };
  const lower = text.toLowerCase();
  if (POKEMON_NAMES_SET.has(lower)) {
    const exact = POKEMON_NAMES.find((p) => p.name.toLowerCase() === lower);
    return { name: exact.name, similarity: 1 };
  }
  let best = null;
  let bestDistance = Infinity;
  for (const p of POKEMON_NAMES) {
    const candidate = p.name.toLowerCase();
    const distance = levenshtein(lower, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = p;
    }
  }
  const maxLength = Math.max(lower.length, best.name.length);
  const similarity = maxLength === 0 ? 0 : 1 - bestDistance / maxLength;
  return { name: similarity >= 0.5 ? best.name : null, similarity };
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}
