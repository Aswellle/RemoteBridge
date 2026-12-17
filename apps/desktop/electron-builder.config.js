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

  // 默认安装包不包含本地 Relay（可选高级能力）。需要内置本地 Relay 的构建
  // 使用 electron-builder.local-relay.config.js（package:*:local-relay 脚本）。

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
