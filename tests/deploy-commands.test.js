import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_PATH, ROOT } from '../bot/deploy-commands.js';
import { DISCORD_CONFIG_PATH, loadDiscordConfig } from '../core/discord-voice.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');
const DEPLOY_SOURCE_PATH = path.join(PROJECT_ROOT, 'bot', 'deploy-commands.js');
const EXPECTED_DISCORD_CONFIG = {
  guildId: '123456789012345678',
  lobbyVoiceChannelId: '234567890123456789',
  temporaryVoiceCategoryId: '345678901234567890',
};
const VALID_CONFIG_DOCUMENT = { discord: EXPECTED_DISCORD_CONFIG };

function writeConfigFixture(contents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unitex-config-test-'));
  const configPath = path.join(directory, 'config.json');
  fs.writeFileSync(
    configPath,
    typeof contents === 'string' ? contents : JSON.stringify(contents),
    'utf8'
  );
  return {
    configPath,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('deploy commandsはプロジェクト直下の.envとconfig.jsonを読む', () => {
  assert.equal(ROOT, PROJECT_ROOT);
  assert.equal(ENV_PATH, path.join(PROJECT_ROOT, '.env'));
  assert.equal(DISCORD_CONFIG_PATH, PROJECT_CONFIG_PATH);
  assert.deepEqual(loadDiscordConfig(DISCORD_CONFIG_PATH), EXPECTED_DISCORD_CONFIG);

  // main()はネットワーク依存のため実行せず、設定ソースだけを固定する。
  const deploySource = fs.readFileSync(DEPLOY_SOURCE_PATH, 'utf8');
  assert.match(deploySource, /const guildId = loadDiscordConfig\(\)\.guildId;/);
  assert.match(deploySource, /const route = Routes\.applicationGuildCommands\(clientId, guildId\);/);
  assert.doesNotMatch(deploySource, /Routes\.applicationCommands\(clientId\)/);
});

test('loadDiscordConfigは指定pathの不正な設定をstrictに拒否する', () => {
  const invalidFixtures = [
    ['不正なJSON', '{"discord":', /config\.jsonを読み込めません/],
    ['discordセクション不足', {}, /discord設定がありません/],
    ['rootの未対応キー', { ...VALID_CONFIG_DOCUMENT, extra: true }, /未対応/],
    [
      'discordの未対応キー',
      { discord: { ...EXPECTED_DISCORD_CONFIG, extra: 'value' } },
      /未対応/,
    ],
    [
      '必須キー不足',
      { discord: { guildId: EXPECTED_DISCORD_CONFIG.guildId } },
      /設定が不足しています/,
    ],
    [
      'ID形式不正',
      { discord: { ...EXPECTED_DISCORD_CONFIG, guildId: 123 } },
      /ID形式が不正です/,
    ],
    [
      'Lobbyとカテゴリーの重複',
      {
        discord: {
          ...EXPECTED_DISCORD_CONFIG,
          temporaryVoiceCategoryId: EXPECTED_DISCORD_CONFIG.lobbyVoiceChannelId,
        },
      },
      /異なる必要があります/,
    ],
  ];

  for (const [label, contents, errorPattern] of invalidFixtures) {
    const fixture = writeConfigFixture(contents);
    try {
      assert.throws(() => loadDiscordConfig(fixture.configPath), errorPattern, label);
    } finally {
      fixture.cleanup();
    }
  }

  const missing = writeConfigFixture(VALID_CONFIG_DOCUMENT);
  fs.rmSync(missing.configPath);
  try {
    assert.throws(() => loadDiscordConfig(missing.configPath), /設定ファイルが見つかりません/);
  } finally {
    missing.cleanup();
  }
});
