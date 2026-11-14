/**
 * デバッグオーバーレイ: 元スクリーンショット上にROIと認識結果を描画する。
 *
 * - フィールドクリック → 画像上の該当ROIを枠表示(OCR誤認識の人間による素早い確認)
 * - debug mode ON時は全ROIとconfidence色分けを表示
 * - debug JSONはダウンロードのみ(サーバーへ画像やJSONを送信しない)
 */

const LEVEL_COLORS = {
  high: '#22c55e',
  medium: '#eab308',
  low: '#ef4444',
  anchor: '#38bdf8',
  none: '#94a3b8',
};

export class DebugOverlay {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.image = null;
    this.regions = [];
    this.highlightKey = null;
    this.showAll = false;
  }

  /**
   * 画像をセットする。前回のImageBitmapはcloseして解放する
   * (新しいデコードが成功した後に解放するため、失敗時は前回表示を維持)。
   */
  async setImage(source) {
    const next = await createImageBitmap(source);
    this.closeImage();
    this.image = next;
    this.canvas.width = this.image.width;
    this.canvas.height = this.image.height;
    this.render();
  }

  /** 現在のImageBitmapを解放する */
  closeImage() {
    if (this.image) {
      try {
        this.image.close();
      } catch {
        // 二重close等の例外は無視
      }
      this.image = null;
    }
  }

  /** 全リソースを解放する(連続OCRテスト・ページ破棄時用) */
  dispose() {
    this.closeImage();
    this.regions = [];
    this.highlightKey = null;
    this.showAll = false;
  }

  setRegions(regions) {
    this.regions = regions ?? [];
    this.render();
  }

  setShowAll(showAll) {
    this.showAll = showAll;
    this.render();
  }

  highlight(regionKey) {
    this.highlightKey = regionKey;
    this.render();
    // ハイライト部分へスクロール
    const region = this.regions.find((r) => r.regionKey === regionKey);
    if (region) {
      const scale = this.canvas.clientWidth / this.canvas.width;
      const top = (region.box.y - 40) * scale;
      this.canvas.parentElement.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    }
  }

  render() {
    const { canvas, ctx, image } = this;
    if (!image) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    for (const region of this.regions) {
      const isHighlight = region.regionKey === this.highlightKey;
      if (!this.showAll && !isHighlight) continue;
      const level = region.level ?? (region.label === 'anchor' ? 'anchor' : 'none');
      const color = isHighlight ? '#f97316' : LEVEL_COLORS[level] ?? LEVEL_COLORS.none;
      ctx.strokeStyle = color;
      ctx.lineWidth = isHighlight ? 3 : 1.5;
      ctx.strokeRect(region.box.x, region.box.y, region.box.width, region.box.height);
      if (this.showAll) {
        const label = `${region.regionKey}${region.text !== undefined ? `: ${String(region.text).slice(0, 24)}` : ''}`;
        ctx.font = '12px system-ui';
        const metrics = ctx.measureText(label);
        ctx.fillStyle = 'rgba(0,0,0,0.7)';
        ctx.fillRect(region.box.x, region.box.y - 14, metrics.width + 6, 14);
        ctx.fillStyle = color;
        ctx.fillText(label, region.box.x + 3, region.box.y - 3);
      }
    }
  }
}

/**
 * デバッグJSONをダウンロードする(サーバー送信はしない)。
 */
export function exportDebugJson(payload, filename = 'unitex-ocr-debug.json') {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
