const fs = require('fs');
const path = require('path');
const base = require('./electron-builder.config.js');

// opt-in 本地 Relay 打包配置：仅 package:*:local-relay 使用。
// 依赖 scripts/bundle-relay.mjs 预先生成的 resources/relay（bundle.js + wrapper.js + native 依赖）。
// 默认 electron-builder.config.js 与 release 流程不包含任何 Relay 服务端产物。
const relayDir = path.resolve(__dirname, 'resources', 'relay');
for (const required of ['bundle.js', 'wrapper.js']) {
  if (!fs.existsSync(path.join(relayDir, required))) {
    throw new Error(
      `resources/relay/${required} is missing; run \`node scripts/bundle-relay.mjs\` before packaging with local relay`,
    );
  }
}

/** @type {import('electron-builder').Configuration} */
module.exports = {
  ...base,
  extraResources: [
    ...(base.extraResources || []),
    {
      from: relayDir,
      to: 'relay',
    },
  ],
};
