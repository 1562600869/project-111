#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const Database = require('better-sqlite3');

// Core Data timestamp epoch offset (2001-01-01 00:00:00 UTC - 1970-01-01 00:00:00 UTC)
const CORE_DATA_EPOCH_OFFSET = 978307200;

function findBackupDir(customPath) {
  if (customPath) {
    if (!fs.existsSync(customPath)) {
      console.error(`指定的备份路径不存在: ${customPath}`);
      process.exit(1);
    }
    return customPath;
  }

  const defaultBase = path.join(
    os.homedir(),
    'Library',
    'Application Support',
    'MobileSync',
    'Backup'
  );

  if (!fs.existsSync(defaultBase)) {
    console.error(`未找到iTunes备份目录: ${defaultBase}`);
    console.error('请使用 --backup <path> 指定备份文件夹路径');
    process.exit(1);
  }

  // List all backup folders, pick the most recently modified one
  const entries = fs.readdirSync(defaultBase, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => {
      const full = path.join(defaultBase, d.name);
      const stat = fs.statSync(full);
      return { name: d.name, path: full, mtime: stat.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  if (entries.length === 0) {
    console.error('未找到任何iOS备份');
    process.exit(1);
  }

  if (entries.length > 1) {
    console.error(`发现 ${entries.length} 个备份，使用最新的: ${entries[0].name}`);
  }

  return entries[0].path;
}

function findHistoryDbHash(manifestDbPath) {
  const db = new Database(manifestDbPath, { readonly: true });
  try {
    const row = db.prepare(
      `SELECT fileID FROM Files
       WHERE domain = 'HomeDomain'
         AND relativePath = 'Library/Safari/History.db'`
    ).get();

    if (!row) {
      console.error('在Manifest.db中未找到Safari History.db');
      console.error('该备份可能未包含Safari历史记录（可能是加密备份或未备份Safari数据）');
      process.exit(1);
    }
    return row.fileID;
  } finally {
    db.close();
  }
}

function locateBackupFile(backupDir, fileHash) {
  // Modern backups: <backup>/<first 2 chars of hash>/<full hash>
  const subDirPath = path.join(backupDir, fileHash.substring(0, 2), fileHash);
  if (fs.existsSync(subDirPath)) return subDirPath;

  // Legacy backups: <backup>/<full hash>
  const flatPath = path.join(backupDir, fileHash);
  if (fs.existsSync(flatPath)) return flatPath;

  console.error(`未找到备份文件: ${fileHash}`);
  console.error(`已检查:\n  ${subDirPath}\n  ${flatPath}`);
  process.exit(1);
}

function escapeCsvField(value) {
  if (value == null) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function coreDataTimestampToISO(timestamp) {
  if (timestamp == null || timestamp === 0) return '';
  const unixMs = (timestamp + CORE_DATA_EPOCH_OFFSET) * 1000;
  return new Date(unixMs).toISOString().replace('T', ' ').replace('Z', '');
}

function extractHistory(historyDbPath) {
  const db = new Database(historyDbPath, { readonly: true });
  try {
    const rows = db.prepare(`
      SELECT
        hi.url,
        COALESCE(hv.title, hi.title, '') AS title,
        hv.visit_time
      FROM history_visits hv
      JOIN history_items hi ON hv.history_item = hi.id
      ORDER BY hv.visit_time DESC
    `).all();
    return rows;
  } finally {
    db.close();
  }
}

function main() {
  const args = process.argv.slice(2);
  let customBackupPath = null;
  let outputFile = null;

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === '--backup' || args[i] === '-b') && args[i + 1]) {
      customBackupPath = args[++i];
    } else if ((args[i] === '--output' || args[i] === '-o') && args[i + 1]) {
      outputFile = args[++i];
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log(`用法: node extract-safari-history.js [选项]

从iTunes/Finder备份中提取Safari浏览器历史记录，输出CSV格式。

选项:
  -b, --backup <path>   指定备份文件夹路径（默认自动查找最新备份）
  -o, --output <file>   输出到文件（默认输出到标准输出）
  -h, --help            显示帮助信息`);
      process.exit(0);
    }
  }

  // Step 1: Find backup directory
  const backupDir = findBackupDir(customBackupPath);
  console.error(`备份目录: ${backupDir}`);

  // Step 2: Open Manifest.db and find Safari History.db hash
  const manifestPath = path.join(backupDir, 'Manifest.db');
  if (!fs.existsSync(manifestPath)) {
    console.error(`未找到 Manifest.db: ${manifestPath}`);
    console.error('请确认指定的路径是一个有效的iOS备份目录');
    process.exit(1);
  }

  const historyHash = findHistoryDbHash(manifestPath);
  console.error(`Safari History.db 哈希: ${historyHash}`);

  // Step 3: Locate the actual file in backup
  const historyDbPath = locateBackupFile(backupDir, historyHash);
  console.error(`历史记录文件: ${historyDbPath}`);

  // Step 4: Extract history records
  const records = extractHistory(historyDbPath);
  console.error(`共找到 ${records.length} 条历史记录`);

  // Step 5: Output CSV
  const lines = ['url,title,visit_time'];
  for (const row of records) {
    const url = escapeCsvField(row.url);
    const title = escapeCsvField(row.title);
    const visitTime = escapeCsvField(coreDataTimestampToISO(row.visit_time));
    lines.push(`${url},${title},${visitTime}`);
  }

  const csv = lines.join('\n') + '\n';

  if (outputFile) {
    fs.writeFileSync(outputFile, csv, 'utf-8');
    console.error(`已写入: ${outputFile}`);
  } else {
    process.stdout.write(csv);
  }
}

main();
