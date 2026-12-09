const path = require('path');

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.remotebridge.desktop',
  productName: 'RemoteBridge',
  directories: {
    output: 'release',
    buildResources: 'resources',
  },
  files: [
    'dist/main/**/*',
    'dist/preload/**/*',
    'dist/renderer/**/*',
  ],

  // better-sqlite3 v13 uses N-API prebuilds, so electron-builder does not need to rebuild it.
  npmRebuild: false,
  // Native modules cannot be loaded from inside app.asar; keep .node files unpacked.
  asarUnpack: ['**/*.node'],

  publish: {
    provider: 'github',
    owner: 'Aswellle',
    repo: 'RemoteBridge',
    releaseType: 'release',
  },

  // relay/ 目录是本地 Relay 的 esbuild 包（bundle.js + wrapper.js + native deps）。
  extraResources: [
    {
      // 本地 Relay bundle（由 scripts/bundle-relay.mjs 生成，package:* 前自动运行）
      from: path.resolve(__dirname, 'resources', 'relay'),
      to: 'relay',
    },
  ],

  win: {
    target: [
      {
        target: 'nsis',
        arch: ['x64'],
      },
    ],
    icon: 'resources/icon.ico',
    artifactName: '${productName}-Setup-${version}.${ext}',
  },
  mac: {
    target: [
      {
        target: 'dmg',
        arch: ['arm64'],   // macos-latest runner is Apple Silicon (arm64)
      },
    ],
    icon: 'resources/icon.png',  // electron-builder auto-converts PNG→ICNS on macOS runner
    artifactName: '${productName}-${version}-${arch}.${ext}',
  },
  linux: {
    target: [
      {
        target: 'AppImage',
        arch: ['x64'],
      },
    ],
    icon: 'resources/icon.png',
    artifactName: '${productName}-${version}.${ext}',
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
  },
};
