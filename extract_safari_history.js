#!/usr/bin/env node

/**
 * 从 iTunes 备份文件夹提取 Safari 浏览器历史记录
 *
 * iTunes 备份结构：
 * - Manifest.db (SQLite): 文件索引，映射原始路径到 SHA1 哈希文件名
 * - Safari 历史记录存储在:
 *   domain = 'AppDomain-com.apple.mobilesafari'
 *   relativePath = 'Library/Safari/History.db'
 * - 备份文件存放位置: <SHA1前2位>/<SHA1>
 * - History.db 是 SQLite 数据库，包含:
 *   - history_items 表: id, url, ...
 *   - history_visits 表: id, history_item, visit_time, title, ...
 *
 * 用法: node extract_safari_history.js [备份目录路径]
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const initSqlJs = require('sql.js');

// ============ 配置 ============
const DEFAULT_BACKUP_BASE = path.join(
  os.homedir(),
  'Library/Application Support/MobileSync/Backup'
);

// ============ 工具函数 ============

/**
 * 将 iOS Core Data 时间戳转换为 JavaScript Date
 * iOS 时间戳基准: 2001-01-01 00:00:00 UTC
 * Unix 时间戳基准: 1970-01-01 00:00:00 UTC
 * 差值: 978307200 秒
 */
function iosTimestampToDate(iosTimestamp) {
  if (!iosTimestamp || iosTimestamp === 0) return null;
  const IOS_EPOCH_OFFSET = 978307200;
  const unixTimestamp = (iosTimestamp + IOS_EPOCH_OFFSET) * 1000;
  return new Date(unixTimestamp);
}

/**
 * 格式化日期为可读字符串
 */
function formatDate(date) {
  if (!date) return '';
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

/**
 * CSV 转义
 */
function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

/**
 * 用 sql.js 打开 SQLite 数据库文件
 */
async function openDb(SQL, filePath) {
  const buffer = fs.readFileSync(filePath);
  return new SQL.Database(buffer);
}

/**
 * 列出备份目录下的所有设备备份
 */
function listBackups(basePath) {
  if (!fs.existsSync(basePath)) {
    console.error(`备份基础目录不存在: ${basePath}`);
    process.exit(1);
  }

  const entries = fs.readdirSync(basePath, { withFileTypes: true });
  const backups = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const backupPath = path.join(basePath, entry.name);
    const manifestDbPath = path.join(backupPath, 'Manifest.db');

    if (fs.existsSync(manifestDbPath)) {
      let deviceName = entry.name;
      let backupDate = '';

      const infoPlistPath = path.join(backupPath, 'Info.plist');
      if (fs.existsSync(infoPlistPath)) {
        try {
          const plistContent = fs.readFileSync(infoPlistPath, 'utf-8');
          const nameMatch = plistContent.match(
            /<key>Device Name<\/key>\s*<string>([^<]+)<\/string>/
          );
          if (nameMatch) deviceName = nameMatch[1];

          const dateMatch = plistContent.match(
            /<key>Last Backup Date<\/key>\s*<date>([^<]+)<\/date>/
          );
          if (dateMatch) backupDate = dateMatch[1];
        } catch {
          // plist 可能是二进制格式，忽略解析错误
        }
      }

      backups.push({
        udid: entry.name,
        path: backupPath,
        deviceName,
        backupDate,
      });
    }
  }

  return backups;
}

/**
 * 从 Manifest.db 中查找 Safari History.db 的备份文件路径
 */
async function findSafariHistoryDb(SQL, backupPath) {
  const manifestDbPath = path.join(backupPath, 'Manifest.db');

  if (!fs.existsSync(manifestDbPath)) {
    throw new Error(`Manifest.db 不存在: ${manifestDbPath}`);
  }

  const db = await openDb(SQL, manifestDbPath);

  try {
    // 查询 Safari 的 History.db
    // domain: 'AppDomain-com.apple.mobilesafari'
    // relativePath: 'Library/Safari/History.db'
    let result = db.exec(`
      SELECT fileID, domain, relativePath, flags
      FROM Files
      WHERE domain LIKE '%mobilesafari%'
        AND relativePath LIKE '%History.db'
        AND flags = 1
      LIMIT 1
    `);

    if (result.length === 0 || result[0].values.length === 0) {
      // 更宽泛的查询
      result = db.exec(`
        SELECT fileID, domain, relativePath, flags
        FROM Files
        WHERE relativePath LIKE '%Safari%History%'
        LIMIT 1
      `);

      if (result.length === 0 || result[0].values.length === 0) {
        return null;
      }
    }

    const row = result[0].values[0];
    const columns = result[0].columns;
    const obj = {};
    columns.forEach((col, i) => (obj[col] = row[i]));

    return {
      fileID: obj.fileID,
      domain: obj.domain,
      relativePath: obj.relativePath,
      fullPath: path.join(backupPath, obj.fileID.slice(0, 2), obj.fileID),
    };
  } finally {
    db.close();
  }
}

/**
 * 从 History.db 中提取浏览历史记录
 */
async function extractHistory(SQL, historyDbPath) {
  if (!fs.existsSync(historyDbPath)) {
    throw new Error(`History.db 文件不存在: ${historyDbPath}`);
  }

  const db = await openDb(SQL, historyDbPath);
  const records = [];

  try {
    // 检查表结构
    const tableResult = db.exec(
      "SELECT name FROM sqlite_master WHERE type='table'"
    );
    const tableNames = tableResult.length > 0
      ? tableResult[0].values.map((v) => v[0])
      : [];

    if (!tableNames.includes('history_items') || !tableNames.includes('history_visits')) {
      throw new Error(`History.db 缺少必要的表。可用表: ${tableNames.join(', ')}`);
    }

    // 查询历史记录，关联 history_items 和 history_visits
    // history_visits.visit_time 是 iOS Core Data 时间戳（自 2001-01-01 起的秒数）
    const result = db.exec(`
      SELECT
        hi.id AS item_id,
        hi.url AS url,
        hv.title AS title,
        hv.visit_time AS visit_time,
        hv.id AS visit_id
      FROM history_visits hv
      JOIN history_items hi ON hv.history_item = hi.id
      ORDER BY hv.visit_time DESC
    `);

    if (result.length > 0) {
      const columns = result[0].columns;
      for (const row of result[0].values) {
        const obj = {};
        columns.forEach((col, i) => (obj[col] = row[i]));

        const visitDate = iosTimestampToDate(obj.visit_time);
        records.push({
          url: obj.url || '',
          title: obj.title || '',
          visitTime: obj.visit_time || 0,
          visitDate: visitDate,
          visitDateStr: formatDate(visitDate),
        });
      }
    }
  } finally {
    db.close();
  }

  return records;
}

/**
 * 将记录输出为 CSV
 */
function outputCsv(records) {
  console.log('url,title,visit_time');

  for (const record of records) {
    const url = csvEscape(record.url);
    const title = csvEscape(record.title);
    const visitTime = csvEscape(record.visitDateStr);
    console.log(`${url},${title},${visitTime}`);
  }
}

/**
 * 输出到文件
 */
function outputCsvToFile(records, outputPath) {
  const lines = ['url,title,visit_time'];

  for (const record of records) {
    const url = csvEscape(record.url);
    const title = csvEscape(record.title);
    const visitTime = csvEscape(record.visitDateStr);
    lines.push(`${url},${title},${visitTime}`);
  }

  fs.writeFileSync(outputPath, lines.join('\n') + '\n', 'utf-8');
  console.error(`已导出 ${records.length} 条记录到: ${outputPath}`);
}

// ============ 主程序 ============

async function main() {
  const args = process.argv.slice(2);

  // 解析命令行参数
  let backupPath = null;
  let outputPath = null;
  let listMode = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--list' || args[i] === '-l') {
      listMode = true;
    } else if (args[i] === '--output' || args[i] === '-o') {
      outputPath = args[++i];
    } else if (args[i] === '--help' || args[i] === '-h') {
      printUsage();
      process.exit(0);
    } else if (!backupPath) {
      backupPath = args[i];
    }
  }

  // 如果没有指定备份路径，自动查找
  if (!backupPath) {
    const backups = listBackups(DEFAULT_BACKUP_BASE);

    if (backups.length === 0) {
      console.error('未找到任何 iTunes 备份。');
      console.error(`已搜索目录: ${DEFAULT_BACKUP_BASE}`);
      console.error('请手动指定备份目录路径作为参数。');
      process.exit(1);
    }

    if (listMode || backups.length > 1) {
      console.error('找到以下备份:\n');
      backups.forEach((b, i) => {
        console.error(`  [${i}] ${b.deviceName}`);
        console.error(`      UDID: ${b.udid}`);
        console.error(`      备份时间: ${b.backupDate || '未知'}`);
        console.error(`      路径: ${b.path}`);
        console.error('');
      });

      if (listMode) {
        process.exit(0);
      }

      console.error(`多个备份，使用最新的: ${backups[0].deviceName}\n`);
    }

    backupPath = backups[0].path;
  }

  // 验证备份目录
  if (!fs.existsSync(backupPath)) {
    console.error(`备份目录不存在: ${backupPath}`);
    process.exit(1);
  }

  const manifestDbPath = path.join(backupPath, 'Manifest.db');
  if (!fs.existsSync(manifestDbPath)) {
    console.error(`无效的备份目录（缺少 Manifest.db）: ${backupPath}`);
    process.exit(1);
  }

  console.error('正在从备份中提取 Safari 历史记录...');
  console.error(`备份目录: ${backupPath}\n`);

  // 初始化 sql.js
  const SQL = await initSqlJs();

  // 查找 Safari History.db
  const historyDbInfo = await findSafariHistoryDb(SQL, backupPath);

  if (!historyDbInfo) {
    console.error('在备份中未找到 Safari History.db。');
    console.error('该备份可能不包含 Safari 浏览历史。');
    process.exit(1);
  }

  console.error('找到 Safari History.db:');
  console.error(`  Domain: ${historyDbInfo.domain}`);
  console.error(`  原始路径: ${historyDbInfo.relativePath}`);
  console.error(`  备份文件: ${historyDbInfo.fileID}`);
  console.error('');

  // 检查备份文件是否存在
  if (!fs.existsSync(historyDbInfo.fullPath)) {
    console.error(`备份文件不存在: ${historyDbInfo.fullPath}`);
    process.exit(1);
  }

  // 提取历史记录
  const records = await extractHistory(SQL, historyDbInfo.fullPath);

  if (records.length === 0) {
    console.error('未找到任何浏览历史记录。');
    process.exit(0);
  }

  console.error(`共提取 ${records.length} 条浏览记录。\n`);

  // 输出结果
  if (outputPath) {
    outputCsvToFile(records, outputPath);
  } else {
    outputCsv(records);
  }
}

function printUsage() {
  console.log(`
用法: node extract_safari_history.js [选项] [备份目录路径]

从 iTunes 备份中提取 Safari 浏览器历史记录，输出为 CSV 格式。

选项:
  -l, --list           列出所有可用的备份
  -o, --output <文件>  将结果输出到文件（默认输出到 stdout）
  -h, --help           显示帮助信息

参数:
  备份目录路径         iTunes 备份目录的路径
                       默认: ~/Library/Application Support/MobileSync/Backup/

示例:
  # 自动查找备份并输出到 stdout
  node extract_safari_history.js

  # 指定备份目录
  node extract_safari_history.js ~/Library/Application\\ Support/MobileSync/Backup/<UDID>

  # 列出所有备份
  node extract_safari_history.js --list

  # 输出到文件
  node extract_safari_history.js -o safari_history.csv

CSV 输出格式:
  url,title,visit_time
  "https://example.com","Example Title","2024-01-15 10:30:00 UTC"
`);
}

// 执行
main().catch((err) => {
  console.error('错误:', err.message);
  process.exit(1);
});
