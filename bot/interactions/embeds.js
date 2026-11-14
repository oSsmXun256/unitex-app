import { EmbedBuilder } from 'discord.js';

const COLOR_RATE = 0x3b82f6;

function fmt(value) {
  return value === null || value === undefined ? '-' : String(value);
}

/**
 * v2 rank表示: Ultra系「Ultra Class 5」、Master/Legend「Master 527 MP」。
 * structured sub-fields(rank_class/rank_points)が無ければlegacy rank文字列をそのまま返す。
 * @param {{rank?: string|null, rankClass?: number|string|null, rankPoints?: number|null}|null} [stats]
 * @returns {string|null} rank未登録時はnull
 */
function formatRankV2(stats) {
  const rank = stats?.rank;
  if (!rank) return null;
  if (rank === 'Master' || rank === 'Legend') {
    const rawPoints = stats.rankPoints;
    if (rawPoints !== null && rawPoints !== undefined && String(rawPoints).trim() !== '') {
      const points = Number(rawPoints);
      if (Number.isInteger(points)) return `${rank} ${points.toLocaleString('en-US')} MP`;
    }
    return rank;
  }
  const rawClass = stats.rankClass;
  if (rawClass !== null && rawClass !== undefined && String(rawClass).trim() !== '') {
    const klass = Number(rawClass);
    if (Number.isInteger(klass) && klass >= 1 && klass <= 5) return `${rank} Class ${klass}`;
  }
  return rank;
}

/** /stats result embed (identity + latest external stats + UniteX rating). */
export function buildStatsEmbed(profile, { sampleCount = null } = {}) {
  const { identity, externalStats, unitexRating } = profile;
  const embed = new EmbedBuilder()
    .setColor(COLOR_RATE)
    .setTitle(identity.uniteName)
    .setDescription('登録プレイヤー情報');

  embed.addFields(
    {
      name: 'Pokémon UNITE',
      value: [
        `Rank: ${fmt(formatRankV2(externalStats))}`,
        `Peak: ${fmt(formatRankV2({ rank: externalStats?.peakRank, rankClass: externalStats?.peakRankClass, rankPoints: externalStats?.peakRankPoints }))}`,
        `Rating: ${fmt(externalStats?.rating)}`,
        `Win Rate: ${externalStats?.winRate != null ? `${externalStats.winRate}%` : '-'}`,
        `Battles: ${fmt(externalStats?.battles)}`,
        `Observed: ${fmt(externalStats?.observedAt?.slice(0, 10))}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: 'UniteX',
      value: [
        `Rating: ${unitexRating.displayRate}`,
        `Confidence: ${unitexRating.confidence}`,
        `Games: ${unitexRating.games}`,
        ...(sampleCount !== null ? [`Samples: ${sampleCount}`] : []),
        `(mu ${Number(unitexRating.mu.toFixed(1))} / sigma ${Number(unitexRating.sigma.toFixed(1))})`,
      ].join('\n'),
      inline: true,
    }
  );
  if (!externalStats) {
    embed.setFooter({ text: '外部スタッツ未登録。OCR入力ページから登録できます' });
  } else if (unitexRating.confidence === 'Low') {
    embed.setFooter({ text: 'Confidence Low: 試合を重ねるまで参考値として扱ってください' });
  }
  return embed;
}
