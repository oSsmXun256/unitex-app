import { pathToFileURL } from "node:url";

import { createPlaywrightIo, probePlayer } from "./lib/uniteapi-probe.mjs";

function printUsage() {
  console.log("使い方:");
  console.log('  node scripts/api-test/test-uniteapi.mjs "<ユーザー名>"');
  console.log("  node scripts/api-test/test-uniteapi.mjs --id <数値ユーザーID>");
  console.log("");
  console.log("終了コード:");
  console.log("  0 成功 / 1 引数エラー / 2 通信・起動エラー / 3 Cloudflare検出");
  console.log("  4 ID特定不可 / 5 プロフィール解析失敗");
}

async function main() {
  const args = process.argv.slice(2);
  let query = null;
  let playerId = null;

  if (args[0] === "--id") {
    playerId = args[1];
    if (!playerId || !/^\d{7,}$/.test(playerId)) {
      printUsage();
      process.exit(1);
    }
  } else {
    query = args[0];
    if (!query || args.length > 1) {
      printUsage();
      process.exit(1);
    }
  }

  const io = createPlaywrightIo();
  const outcome = await probePlayer({ query, playerId }, io);
  io.log(`終了コード: ${outcome.exitCode}`);
  process.exit(outcome.exitCode);
}

const invokedDirectly =
  import.meta.url === pathToFileURL(process.argv[1] ?? "").href &&
  !process.env.NODE_TEST_CONTEXT;

if (invokedDirectly) {
  await main();
}
