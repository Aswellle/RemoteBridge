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

  // dlopen hook (electron-binding.ts) 重定向加载 .cache/ 中的 Electron 预编译二进制，
  // 无需 electron-builder 再次 rebuild。
  npmRebuild: false,

  publish: {
    provider: 'github',
    owner: 'Aswellle',
    repo: 'RemoteBridge',
    releaseType: 'release',
  },

  // 打包后 __dirname 从 app.asar/dist/main 向上遍历跨越 ASAR 边界到 resources/，
  // 此处将 .cache/better_sqlite3.electron.node 放入 resources/.cache/ 供 hook 找到。
  // relay/ 目录是本地 Relay 的 esbuild 包（bundle.js + wrapper.js + native deps）。
  extraResources: [
    {
      // 绝对路径：避免 electron-builder 不跟随 ../../ 相对路径到项目目录之外
      from: path.resolve(__dirname, '..', '..', '.cache', 'better_sqlite3.electron.node'),
      to: '.cache/better_sqlite3.electron.node',
    },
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
  },
  mac: {
    target: [
      {
        target: 'dmg',
        arch: ['arm64'],   // macos-latest runner is Apple Silicon (arm64)
      },
    ],
    icon: 'resources/icon.png',  // electron-builder auto-converts PNG→ICNS on macOS runner
  },
  linux: {
    target: [
      {
        target: 'AppImage',
        arch: ['x64'],
      },
    ],
    icon: 'resources/icon.png',
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
  },
};
