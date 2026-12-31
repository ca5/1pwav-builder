# 1PWAV Builder

Web-based project editor and packer for **`.1pwav`** multi-track stem audio files.

複数のステムオーディオ（WAV）を 1 本の多チャンネル WAV ファイル（`.1pwav`）にまとめ、テンポマップやトラックメタデータを `1pwv` カスタム RIFF チャンクへ埋め込んで書き出すブラウザ完結型の作成ツールです。すべての音声処理はブラウザ上でローカル実行され、音声ファイルが外部サーバーへ送信されることはありません。

## Features

- **Multi-track `.1pwav` Packing & Unpacking**: 複数のモノラル / ステレオ WAV ステムをインターリーブし、16-bit PCM / 24-bit PCM / 32-bit IEEE Float の `.1pwav` ファイルとしてエクスポート・インポート可能。
- **Embedded `1pwv` Metadata Chunk**: トラック構成、カラー、BPM / TempoMap、事前計算済み波形 Overview を RIFF カスタムチャンクに格納。
- **Sync Clock & TempoMap Detection / Synthesis**: シンククロック波形からの自動テンポマップ検出、または固定 BPM からのシンククロック生成に対応。
- **Teensy 4.1 / M8 Compatibility Profile**: 512 バイトセクタアライメント（`JUNK` チャンク調整）や Overview 省略など、組み込みプレイヤー向けプロファイルをサポート。
- **Browser Preview Playback**: Web Audio API によるマルチトラック同期プレビュー再生（Mute / Solo / ボリューム調整）。

## Getting Started

### Requirements

- Node.js 18+
- npm

### Development

```bash
npm install
npm run dev
```

Open `http://localhost:5173` in your browser.

### Build & Test

```bash
# Run unit tests
npm test

# Production build
npm run build

# Preview production build
npm run preview
```

## GitHub Pages Deployment

このリポジトリは GitHub Actions（`.github/workflows/deploy-pages.yml`）による GitHub Pages 自動デプロイに対応しています。

1. GitHub 上でリポジトリを作成し、`main` ブランチを push します。
2. リポジトリの **Settings → Pages → Build and deployment → Source** で **GitHub Actions** を選択します。
3. `main` への push（または Actions タブからの手動実行）でテスト・ビルドが走り、Builder アプリ本体とあわせて `README.md` / `LICENSE` が GitHub Pages に公開されます。

## License

MIT License. See [LICENSE](./LICENSE) for details.
