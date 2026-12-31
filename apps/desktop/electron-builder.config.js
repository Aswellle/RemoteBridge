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
      {
        target: 'zip',
        arch: ['arm64'],
      },
    ],
    icon: 'resources/icon.png',  // electron-builder auto-converts PNG→ICNS on macOS runner
    artifactName: '${productName}-${version}-${arch}.${ext}',
    // 代码签名/公证依赖外部证书与 Apple 凭据（CSC_LINK/CSC_KEY_PASSWORD、
    // APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID）。未配置时 release
    // 流程通过 CSC_IDENTITY_AUTO_DISCOVERY=false 产出未签名包；配置好凭据后
    // 移除该环境变量并设置 mac.notarize = true 即可启用签名与公证。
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
