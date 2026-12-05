// 源码 ↔ APK 包内资产 字节一致性核验（SHA256）
const fs = require('fs');
const crypto = require('crypto');
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase();
const base = 'E:\\WorkBuddySpaces\\聚水潭库存App\\';
const lines = [];
const pairs = [
  ['www\\vendor\\api-core.js', '参考\\_unpack\\assets_public_vendor_api-core.js'],
  ['www\\app.js', '参考\\_unpack\\assets_public_app.js'],
  ['www\\app.css', '参考\\_unpack\\assets_public_app.css'],
  ['www\\index.html', '参考\\_unpack\\assets_public_index.html'],
];
for (const [a, b] of pairs) {
  try {
    const ha = sha(base + a), hb = sha(base + b);
    const szA = fs.statSync(base + a).size, szB = fs.statSync(base + b).size;
    lines.push((ha === hb ? 'SAME' : 'DIFF') + '  ' + a + '  ' + szA + 'B vs ' + szB + 'B  ' + ha.slice(0, 12) + ' / ' + hb.slice(0, 12));
  } catch (e) { lines.push('ERR   ' + a + ' -> ' + String(e.message || e)); }
}
// APK 根目录副本 vs gradle 产物
try {
  const apkA = sha(base + '聚水潭库存-v1.0-debug.apk');
  const apkB = sha(base + 'android\\app\\build\\outputs\\apk\\debug\\app-debug.apk');
  lines.push((apkA === apkB ? 'SAME' : 'DIFF') + '  聚水潭库存-v1.0-debug.apk(根) vs app-debug.apk(gradle)  ' + apkA.slice(0, 16) + ' / ' + apkB.slice(0, 16));
  lines.push('APK_SHA256=' + apkA);
} catch (e) { lines.push('ERR   apk -> ' + String(e.message || e)); }
fs.writeFileSync('E:\\WorkBuddySpaces\\聚水潭库存App\\参考\\_hash_result.txt', lines.join('\r\n'), 'utf8');
