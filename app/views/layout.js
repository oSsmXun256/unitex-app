/** Minimal shared helpers for the UniteX web admin UI. */

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function layout({ title, body }) {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - UniteX</title>
<link rel="stylesheet" href="/css/style.css">
</head>
<body>
<header class="topbar">
  <a class="brand" href="/players/import">UniteX</a>
  <nav>
    <a href="/players/import">プレイヤー登録</a>
    <a href="/players">プレイヤー</a>
    <a href="/matches/import">試合読込</a>
    <a href="/matches">試合履歴</a>
    <a href="/teams">チーム分け</a>
  </nav>
</header>
<main>
${body}
</main>
<footer class="footer">UniteX admin - local management UI (no authentication: do not expose publicly)</footer>
</body>
</html>`;
}
