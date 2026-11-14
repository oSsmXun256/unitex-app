import process from 'node:process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REST, Routes } from 'discord.js';
import { loadEnvFile } from '../core/env.js';
import { loadDiscordConfig } from '../core/discord-voice.js';
import { commands } from './commands/index.js';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENV_PATH = path.join(ROOT, '.env');

async function main() {
  loadEnvFile();
  const token = process.env.DISCORD_TOKEN;
  const clientId = process.env.DISCORD_CLIENT_ID;

  if (!token || !clientId) {
    console.error('DISCORD_TOKEN と DISCORD_CLIENT_ID を .env に設定してください。');
    process.exit(1);
  }

  const guildId = loadDiscordConfig().guildId;

  const rest = new REST().setToken(token);
  const body = commands.map((command) => command.data.toJSON());
  const route = Routes.applicationGuildCommands(clientId, guildId);

  console.log(`Registering ${body.length} commands (guild ${guildId})...`);
  const result = await rest.put(route, { body });
  console.log(`Registered: ${result.map((cmd) => cmd.name).join(', ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
